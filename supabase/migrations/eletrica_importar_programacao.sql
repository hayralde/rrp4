alter table public.eletrica_tarefas add column if not exists importada boolean not null default false;
create unique index if not exists uq_eletrica_importada
  on public.eletrica_tarefas (os, matricula, data_programada) where importada;

insert into public.eletrica_colaboradores (matricula, nome, turno) values
  ('941', 'PATRIC RODRIGUES ALVES', 'A'),
  ('992', 'PABLO DA SILVA LOBATO', 'A')
on conflict (matricula) do nothing;

update public.eletrica_colaboradores c set turno = v.turno
from (values ('195','B'), ('229','C'), ('707','A')) v(matricula, turno)
where c.matricula = v.matricula;
