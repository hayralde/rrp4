import postgres from "npm:postgres@3.4.5";

const sql = postgres(Deno.env.get("SUPABASE_DB_URL")!, { prepare: false, max: 2, idle_timeout: 20 });

const PONTOS = { concluidaNoPrazo: 10, concluidaAtrasada: 3, naoCumprida: -5 };
const CHECKLIST_DESC = "Check - list";
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
};

class HttpError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

// deno-lint-ignore no-explicit-any
type Sql = any;
// deno-lint-ignore no-explicit-any
type Body = Record<string, any>;

const todayISO = () => new Date().toISOString().slice(0, 10);
function addDaysISO(dateISO: string, n: number) {
  const d = new Date(dateISO + "T00:00:00Z");
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
// Período = bloco fixo de 2 dias corridos, não alinhado ao mês.
function periodStartISO(dateISO: string) {
  const day = Math.floor(new Date(dateISO + "T00:00:00Z").getTime() / 86400000);
  return new Date(Math.floor(day / 2) * 2 * 86400000).toISOString().slice(0, 10);
}

async function requireAdmin(password: unknown, message = "Senha de administrador inválida.") {
  const [row] = await sql`select valor from public.eletrica_config where chave = 'admin_password'`;
  if (!row || password !== row.valor) throw new HttpError(401, message);
}

// Próxima data livre: no máximo 2 tarefas por período de 2 dias e nunca em dia de folga.
async function findAvailableSlot(tx: Sql, matricula: string, desired: string) {
  const hoje = todayISO();
  let day1 = periodStartISO(desired);
  for (let i = 0; i < 400; i++) {
    const day2 = addDaysISO(day1, 1);
    const [{ n }] = await tx`
      select count(*)::int as n from public.eletrica_tarefas
      where matricula = ${matricula} and data_programada in (${day1}::date, ${day2}::date) and status <> 'pendente'`;
    if (n < 2) {
      for (const cand of desired === day2 ? [day2, day1] : [day1, day2]) {
        if (cand < hoje) continue;
        const folga = await tx`
          select 1 from public.eletrica_folgas where matricula = ${matricula} and data = ${cand}::date`;
        if (folga.length === 0) return cand;
      }
    }
    day1 = addDaysISO(day1, 2);
  }
  return null;
}

async function getState() {
  const hoje = todayISO();
  await sql`
    insert into public.eletrica_tarefas (descricao, status, matricula, data_programada, prazo_final, is_checklist)
    select ${CHECKLIST_DESC}, 'atribuida', c.matricula, ${hoje}::date, ${hoje}::date, true
    from public.eletrica_colaboradores c
    where not exists (select 1 from public.eletrica_folgas f where f.matricula = c.matricula and f.data = ${hoje}::date)
      and not exists (select 1 from public.eletrica_tarefas t
        where t.matricula = c.matricula and t.data_programada = ${hoje}::date and t.is_checklist)
    on conflict do nothing`;
  await sql`
    with vencidas as (
      update public.eletrica_tarefas set status = 'atrasada', penalizada = true
      where status = 'atribuida' and prazo_final < ${hoje}::date and not penalizada
      returning matricula
    ), por_colab as (select matricula, count(*)::int as n from vencidas group by matricula)
    update public.eletrica_colaboradores c
    set pontos = c.pontos + p.n * ${PONTOS.naoCumprida}::int, atrasadas = c.atrasadas + p.n
    from por_colab p where p.matricula = c.matricula`;

  const [colaboradores, tarefas, folgaRows] = await Promise.all([
    sql`select matricula, nome, turno, pontos, concluidas, atrasadas
        from public.eletrica_colaboradores order by turno, nome`,
    sql`select id, os, descricao, status, matricula, is_checklist as "isChecklist",
          to_char(data_programada,'YYYY-MM-DD') as "scheduledDate",
          to_char(prazo_final,'YYYY-MM-DD') as "dueDate",
          to_char(data_conclusao,'YYYY-MM-DD') as "completedDate"
        from public.eletrica_tarefas order by id`,
    sql`select matricula, to_char(data,'YYYY-MM-DD') as data from public.eletrica_folgas order by data`,
  ]);
  const folgas: Record<string, string[]> = {};
  for (const r of folgaRows) (folgas[r.matricula] ??= []).push(r.data);
  return { hoje, colaboradores, tarefas, folgas };
}

async function createTask(body: Body) {
  await requireAdmin(body.adminPassword);
  const descricao = String(body.descricao ?? "").trim();
  if (!descricao) throw new HttpError(400, "Descrição da atividade é obrigatória.");
  let os: number | null = null;
  if (body.os !== undefined && body.os !== null && body.os !== "") {
    os = parseInt(body.os, 10);
    if (!Number.isFinite(os)) throw new HttpError(400, "Número da OS/SS inválido.");
  }
  const [row] = await sql`
    insert into public.eletrica_tarefas (os, descricao) values (${os}, ${descricao}) returning id`;
  return { ok: true, id: row.id };
}

async function assignTask(id: number, body: Body) {
  await requireAdmin(body.adminPassword);
  const matricula = String(body.matricula ?? "");
  const desired = String(body.scheduledDate ?? "");
  if (!matricula || !DATE_RE.test(desired)) throw new HttpError(400, "Dados incompletos.");
  return await sql.begin(async (tx: Sql) => {
    // O lock no colaborador serializa atribuições simultâneas e preserva o limite por período.
    const colab = await tx`
      select 1 from public.eletrica_colaboradores where matricula = ${matricula} for update`;
    if (colab.length === 0) throw new HttpError(404, "Colaborador não encontrado.");
    const [t] = await tx`select status from public.eletrica_tarefas where id = ${id} for update`;
    if (!t) throw new HttpError(404, "Tarefa não encontrada.");
    if (t.status !== "pendente") throw new HttpError(409, "Essa tarefa já foi distribuída.");
    const scheduledDate = await findAvailableSlot(tx, matricula, desired);
    if (!scheduledDate) {
      throw new HttpError(409, "Não foi possível encontrar uma data disponível para esse colaborador.");
    }
    const dueDate = addDaysISO(scheduledDate, 2);
    await tx`
      update public.eletrica_tarefas
      set status = 'atribuida', matricula = ${matricula},
          data_programada = ${scheduledDate}::date, prazo_final = ${dueDate}::date
      where id = ${id}`;
    return { ok: true, scheduledDate, dueDate };
  });
}

async function completeTask(id: number, body: Body) {
  if (!body.matricula) throw new HttpError(400, "Matrícula obrigatória.");
  return await sql.begin(async (tx: Sql) => {
    const [t] = await tx`select matricula, status from public.eletrica_tarefas where id = ${id} for update`;
    if (!t) throw new HttpError(404, "Tarefa não encontrada.");
    if (t.matricula !== body.matricula) throw new HttpError(403, "Esta tarefa não é sua.");
    if (t.status === "aguardando_aprovacao") throw new HttpError(409, "Tarefa já enviada para aprovação.");
    if (t.status === "concluida") throw new HttpError(409, "Tarefa já concluída.");
    await tx`
      update public.eletrica_tarefas
      set status = 'aguardando_aprovacao', data_conclusao = ${todayISO()}::date where id = ${id}`;
    return { ok: true, aguardandoAprovacao: true };
  });
}

async function approveTask(id: number, body: Body) {
  await requireAdmin(body.adminPassword);
  return await sql.begin(async (tx: Sql) => {
    const [t] = await tx`
      select matricula, status, coalesce(data_conclusao <= prazo_final, true) as no_prazo
      from public.eletrica_tarefas where id = ${id} for update`;
    if (!t) throw new HttpError(404, "Tarefa não encontrada.");
    if (t.status !== "aguardando_aprovacao") {
      throw new HttpError(409, "Essa tarefa não está aguardando aprovação.");
    }
    // Pontua pela data em que o colaborador concluiu, não pela data da aprovação.
    const pontosGanhos = t.no_prazo ? PONTOS.concluidaNoPrazo : PONTOS.concluidaAtrasada;
    await tx`update public.eletrica_tarefas set status = 'concluida' where id = ${id}`;
    await tx`
      update public.eletrica_colaboradores
      set pontos = pontos + ${pontosGanhos}::int, concluidas = concluidas + 1 where matricula = ${t.matricula}`;
    return { ok: true, pontosGanhos, noPrazo: t.no_prazo, matricula: t.matricula };
  });
}

const primeiroNome = (s: unknown) =>
  String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim().toUpperCase().split(/\s+/)[0];

class DryRun extends Error {}

// Sincroniza a programação de hoje em diante. Cada (OS, pessoa, dia) é uma tarefa, porque a mesma OS
// pode ocupar vários dias ou várias pessoas. Com confirmar=false, calcula tudo e desfaz (prévia).
async function importTasks(body: Body) {
  await requireAdmin(body.adminPassword);
  if (!Array.isArray(body.linhas) || body.linhas.length === 0) {
    throw new HttpError(400, "Nenhuma OS encontrada no arquivo.");
  }
  if (body.linhas.length > 3000) throw new HttpError(400, "Arquivo grande demais.");
  const hoje = todayISO();
  const itens: Body[] = [];
  const naoCadastrados: Body[] = [];
  let passadas = 0, removidas = 0;

  try {
    await sql.begin(async (tx: Sql) => {
      const colabs = await tx`select matricula, nome from public.eletrica_colaboradores order by matricula for update`;
      const porNome = new Map<string, string[]>();
      for (const c of colabs) {
        const k = primeiroNome(c.nome);
        porNome.set(k, [...(porNome.get(k) ?? []), c.matricula]);
      }
      const vistos = new Set<string>();
      const linhas: Body[] = [];
      for (const l of body.linhas) {
        const os = Number(l?.os);
        const data = String(l?.data ?? "");
        // A tela monta HTML com a descrição, então os sinais < e > são trocados.
        const descricao = String(l?.descricao ?? "").replace(/</g, "‹").replace(/>/g, "›").trim().slice(0, 2000);
        if (!Number.isInteger(os) || os <= 0 || os > 2147483647 || !DATE_RE.test(data) ||
          Number.isNaN(Date.parse(data)) || addDaysISO(data, 0) !== data || !descricao) {
          throw new HttpError(400, `Linha inválida no arquivo (OS ${String(l?.os).slice(0, 20)}, dia ${data.slice(0, 10)}).`);
        }
        if (data < hoje) { passadas++; continue; }
        const nome = primeiroNome(l.nome).replace(/[^A-Z]/g, "");
        const mats = porNome.get(nome) ?? [];
        if (mats.length !== 1) { naoCadastrados.push({ nome, os, data }); continue; }
        const chave = `${os}|${mats[0]}|${data}`;
        if (vistos.has(chave)) continue;
        vistos.add(chave);
        linhas.push({ os, data, descricao, matricula: mats[0], chave });
      }

      const atuais: Body[] = await tx`
        select id, os, matricula, status, descricao, to_char(data_programada,'YYYY-MM-DD') as data
        from public.eletrica_tarefas where importada order by data_programada for update`;
      const porChave = new Map(atuais.map((t) => [`${t.os}|${t.matricula}|${t.data}`, t]));
      const usados = new Set(linhas.map((l) => porChave.get(l.chave)?.id).filter(Boolean));
      const folgas = new Set((await tx`
        select matricula || '|' || to_char(data,'YYYY-MM-DD') as k from public.eletrica_folgas
        where data >= ${hoje}::date`).map((f: Body) => f.k));

      for (const l of linhas) {
        const prazo = addDaysISO(l.data, 2);
        const item: Body = { os: l.os, data: l.data, descricao: l.descricao, matricula: l.matricula,
          folga: folgas.has(`${l.matricula}|${l.data}`) };
        itens.push(item);
        const igual = porChave.get(l.chave);
        if (igual) {
          item.acao = "igual";
          if (igual.descricao !== l.descricao) {
            await tx`update public.eletrica_tarefas set descricao = ${l.descricao} where id = ${igual.id}`;
            item.acao = "atualizada";
          }
          continue;
        }
        // Mesma OS e pessoa em outro dia, ainda não feita: foi reprogramada.
        const movida = atuais.find((t) => !usados.has(t.id) && t.os === l.os && t.matricula === l.matricula &&
          (t.status === "atribuida" || t.status === "atrasada"));
        if (movida) {
          usados.add(movida.id);
          await tx`
            update public.eletrica_tarefas
            set descricao = ${l.descricao}, status = 'atribuida', penalizada = false,
                data_programada = ${l.data}::date, prazo_final = ${prazo}::date
            where id = ${movida.id}`;
          item.acao = "reprogramada";
          item.de = movida.data;
          continue;
        }
        await tx`
          insert into public.eletrica_tarefas (os, descricao, status, matricula, data_programada, prazo_final, importada)
          values (${l.os}, ${l.descricao}, 'atribuida', ${l.matricula}, ${l.data}::date, ${prazo}::date, true)`;
        item.acao = "nova";
      }

      // O que saiu da programação sai do app, só dentro do período do arquivo e se ninguém concluiu.
      const ultima = linhas.reduce((m, l) => (l.data > m ? l.data : m), "");
      const sobras = atuais.filter((t) => !usados.has(t.id) && t.status === "atribuida" && t.data >= hoje && t.data <= ultima);
      removidas = sobras.length;
      if (removidas) await tx`delete from public.eletrica_tarefas where id in ${tx(sobras.map((t) => t.id))}`;

      if (body.confirmar !== true) throw new DryRun();
    });
  } catch (err) {
    if (!(err instanceof DryRun)) throw err;
  }
  return { ok: true, confirmado: body.confirmar === true, itens, naoCadastrados, passadas, removidas };
}

async function resetTasks(body: Body) {
  await requireAdmin(body.adminPassword);
  await sql.begin(async (tx: Sql) => {
    await tx`delete from public.eletrica_tarefas where is_checklist or importada`;
    await tx`
      update public.eletrica_tarefas
      set status = 'pendente', matricula = null, data_programada = null,
          prazo_final = null, data_conclusao = null, penalizada = false`;
    await tx`update public.eletrica_colaboradores set pontos = 0, concluidas = 0, atrasadas = 0`;
  });
  return { ok: true };
}

async function route(req: Request) {
  const path = new URL(req.url).pathname.replace(/^.*?\/eletrica-api/, "");
  if (req.method === "GET") {
    if (path === "/api/health") return { ok: true };
    if (path === "/api/state") return await getState();
  }
  if (req.method === "POST") {
    const body: Body = (await req.json().catch(() => null)) ?? {};
    if (path === "/api/admin/login") {
      await requireAdmin(body.password, "Senha incorreta.");
      return { ok: true };
    }
    if (path === "/api/tasks") return await createTask(body);
    if (path === "/api/tasks/import") return await importTasks(body);
    if (path === "/api/tasks/reset") return await resetTasks(body);
    const m = path.match(/^\/api\/tasks\/(\d{1,9})\/(assign|complete|approve)$/);
    if (m) {
      const handler = { assign: assignTask, complete: completeTask, approve: approveTask }[m[2]]!;
      return await handler(Number(m[1]), body);
    }
  }
  throw new HttpError(404, "Rota não encontrada.");
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  try {
    return Response.json(await route(req), { headers: CORS });
  } catch (err) {
    if (err instanceof HttpError) {
      return Response.json({ error: err.message }, { status: err.status, headers: CORS });
    }
    console.error(err);
    return Response.json({ error: "Erro interno do servidor." }, { status: 500, headers: CORS });
  }
});
