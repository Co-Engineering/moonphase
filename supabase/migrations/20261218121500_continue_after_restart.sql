-- ===========================================================================
-- Continuing interrupted work after a server restart, if a person asks for it
--
-- After a reboot the monitor brings each session back with `claude --continue`,
-- which reopens the conversation and then sits there: an agent that was halfway
-- through a task waits for someone to notice and type "carry on". With this on,
-- Moonphase types that for a session that was working when it went away, once
-- Claude Code is ready for it.
--
-- On the personal profile, next to the rest of what a person sets once and
-- expects everywhere. Off by default: picking work back up unattended is the
-- person's call, since the step that was cut short may have to be checked
-- rather than repeated.
-- ===========================================================================

alter table public.workspace_profiles
  add column continue_after_restart boolean not null default false;
