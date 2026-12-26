-- The host's global agent config as the turn saw it, the runner's `hostConfig` fingerprint as JSON
-- (`@artscii/shared/host-config`): the global instruction files and skills the provider could load, by name and
-- SHA-256 only, plus one combined hash. NULL for manual turns, turns before this, and runners that do not send it.
ALTER TABLE turn ADD COLUMN host_config_json TEXT;
