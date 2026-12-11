-- RL-021: Status „zurückgestellt“ für private Workspaces. Nicht verworfen, nur
-- nicht jetzt; zählt nicht als offen. Rein additiv: Die alte Liste bleibt
-- vollständig erlaubt.

alter table suggestions drop constraint suggestions_status_check;

alter table suggestions
  add constraint suggestions_status_check
  check (status in (
    'neu','offen','in Bearbeitung','im Test','wartend','gelöst','geschlossen',
    'wird geprüft','wird umgesetzt','ist umgesetzt','wird nicht umgesetzt',
    'zurückgestellt'
  ));
