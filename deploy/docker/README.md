# Docker

Two containers: the app, and the capture worker with Chromium's own sandbox switched on. You need Docker with the
Compose plugin. `npm run dev` is the simpler way to try ArtSCII; use this when you want the pieces that get captured to
run in a container without a route to the internet.

From the repo root:

```sh
alias artscii='docker compose -f deploy/docker/compose.yml'
artscii up -d --build artscii-app

# The worker needs a token, because the app asks for sign-in when it runs in a container.
( umask 077; printf 'ARTSCII_CAPTURE_TOKEN=%s\n' \
  "$(artscii exec -T artscii-app node apps/server/src/auth/cli.ts create capture 2>/dev/null | tail -n1)" \
  > deploy/docker/capture.env )
artscii up -d --build artscii-capture

# Your own token for the sign-in page. It is shown once.
artscii exec artscii-app node apps/server/src/auth/cli.ts create ui --label me
```

Open <http://localhost:8787> and sign in. `artscii ps` should show both containers as healthy.

Your data is in the `artscii_data` volume. `artscii down` keeps it; `artscii down -v` deletes it.

The compose file publishes the ports on `127.0.0.1` only. To reach the app from another device, put a proxy with https
in front, with one host name for the app and another for the pieces, and set `APP_ORIGINS` and `RENDER_ORIGIN` to them.
Do not publish the ports on the network directly.

`chromium-seccomp.json` is Docker's default profile plus `clone` and `unshare`, which Chromium's sandbox needs. Do not
replace it with `seccomp=unconfined` or `privileged`.
