create table if not exists public.eletrica_colaboradores (
  matricula   text primary key,
  nome        text not null,
  turno       text,
  pontos      integer not null default 0,
  concluidas  integer not null default 0,
  atrasadas   integer not null default 0
);

create table if not exists public.eletrica_tarefas (
  id               serial primary key,
  os               integer,
  descricao        text not null,
  status           text not null default 'pendente' check (status in ('pendente','atribuida','aguardando_aprovacao','concluida','atrasada')),
  matricula        text references public.eletrica_colaboradores(matricula),
  data_programada  date,
  prazo_final      date,
  data_conclusao   date,
  penalizada       boolean not null default false,
  is_checklist     boolean not null default false,
  criada_em        timestamptz not null default now()
);
create index if not exists idx_eletrica_tarefas_matricula on public.eletrica_tarefas(matricula);
create index if not exists idx_eletrica_tarefas_status on public.eletrica_tarefas(status);
create index if not exists idx_eletrica_tarefas_data_programada on public.eletrica_tarefas(data_programada);

create table if not exists public.eletrica_folgas (
  id         serial primary key,
  matricula  text not null references public.eletrica_colaboradores(matricula) on delete cascade,
  data       date not null,
  unique(matricula, data)
);
create index if not exists idx_eletrica_folgas_matricula_data on public.eletrica_folgas(matricula, data);

create table if not exists public.eletrica_config (
  chave text primary key,
  valor text not null
);

alter table public.eletrica_colaboradores enable row level security;
alter table public.eletrica_tarefas enable row level security;
alter table public.eletrica_folgas enable row level security;
alter table public.eletrica_config enable row level security;

-- Leitura pública (o app não usa Supabase Auth; todo mundo lê com a chave anônima).
-- Nenhuma policy de INSERT/UPDATE/DELETE é criada aqui: escritas só acontecem
-- via Edge Functions, que usam a service role key e ignoram RLS.
-- eletrica_config não tem policy de SELECT nenhuma — fica inacessível pra
-- anon/authenticated (é onde mora a senha do admin), só a service role lê.
create policy "eletrica_colaboradores_select" on public.eletrica_colaboradores for select using (true);
create policy "eletrica_tarefas_select" on public.eletrica_tarefas for select using (true);
create policy "eletrica_folgas_select" on public.eletrica_folgas for select using (true);

create unique index if not exists uq_eletrica_checklist_dia
  on public.eletrica_tarefas (matricula, data_programada) where is_checklist;
alter publication supabase_realtime add table public.eletrica_tarefas, public.eletrica_colaboradores;
