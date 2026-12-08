# Contributing

## Tests pass locally before every push

Run the repo's full CI checks on your machine and push only when they all pass. Running only the tests for the files you changed is not enough: repo-wide guard tests (OpenAPI, exemptions, error catalog, migrations, translations) catch what a focused run misses. If a check can't run locally, say so in the pull request.

| Repo | Run before pushing |
|---|---|
| r_backend | `python manage.py makemigrations --check --dry-run`, `ruff check`, then the whole `pytest` suite |
| r_frontend | `npm run lint`, `npm run build`, `npm test` |
| reckot_mobile | `flutter analyze --no-fatal-infos --no-fatal-warnings`, `flutter test` |
| r_website | `npm run format:check`, `npm run lint`, `npm test`, `npm run build` |
| r_shortlinks | `uv run pytest -q`, `uv run ruff check .` |
| meet-recorder | `npm ci`, `npm test`, `npm run build` |
| .github | `node --test scripts/*.test.js` |

If CI fails after a push, fix it, run the full suite again locally, then push. Put the local result in the pull request's "How was it tested?" section.
