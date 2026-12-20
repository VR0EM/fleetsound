# Contributing

Thanks for helping with FleetSound. Bug reports, ideas and pull requests are all welcome.

## Getting started

You need Node.js 22 or newer. The simulation runs without installing anything:

```bash
npm start     # the simulation on http://localhost:3080
npm test      # the test suite (node:test)
```

To work on the real bot, run `npm install` and install `ffmpeg` and `yt-dlp`, or use `docker compose up --build`.

## How the code is organised

- `src/core/`: the engine. Keep Discord, YouTube and Spotify details out of it.
- `src/adapters/`: the integrations, and their simulated twins.
- `src/app.js`, `src/auth.js`, `src/store.js`: HTTP, sign-in and saved state.
- `public/`: the web remote, plain HTML, CSS and JavaScript without a build step.
- `test/`: one file per area.

[ARCHITECTURE.md](ARCHITECTURE.md) explains how it all fits together.

## Pull requests

- Keep a change focused on one thing, and add or update tests for it.
- `npm test` must pass; CI also builds the Docker image.
- FleetSound is deliberately small. Please open an issue before adding a dependency or a large feature.
- Describe what changes for the people using it.

## Releasing

1. Raise `version` in `package.json` and add a section for it to [CHANGELOG.md](CHANGELOG.md).
2. Commit, then tag and push: `git tag v1.2.0 && git push origin v1.2.0`.

The release workflow tests the tag, publishes `ghcr.io/<owner>/fleetsound:<version>` and `:latest` for `amd64` and `arm64`, and creates a GitHub release with the changelog notes.

## Maintenance

- Every Monday a workflow checks for a new yt-dlp release and opens a pull request with its version and checksum. YouTube changes often, so these are worth shipping soon.
- Dependabot proposes updates for the npm packages, the GitHub Actions and the Node base image.
- Changes reach `main` through pull requests that pass CI.
