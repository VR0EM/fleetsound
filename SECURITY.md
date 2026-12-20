# Security

Please report security problems privately, through GitHub's
[private vulnerability reporting](https://github.com/VR0EM/fleetsound/security/advisories/new),
not in a public issue. You will get an answer as soon as possible, and credit if you want it.

Only the latest release gets fixes.

## Running FleetSound safely

- Keep `.env` private: it holds the bot token and secrets.
- Do not expose the web remote to the internet without Discord sign-in or an `ACCESS_TOKEN`. Prefer a tunnel (Cloudflare Tunnel, Tailscale Funnel) over opening ports.
- The container runs as an unprivileged user and needs no extra capabilities.
