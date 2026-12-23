<!-- agents-md:begin overview -->

# Dx29_client_gpt

> 🩺 DxGPT client: Angular web app for AI-powered differential diagnosis support from symptoms

- Repository: `foundation29org/Dx29_client_gpt`
- Main language: TypeScript
- Topics: `ai`, `angular`, `dxgpt`, `foundation29`, `healthcare`, `llm`, `rare-diseases`, `typescript`
- Default branch: `main` (protected: changes only through pull requests)

<!-- agents-md:end overview -->

<!-- agents-md:begin commands -->

## Setup, build and test commands

These commands are the ones CI runs on every pull request, so they are known to work in a clean environment. Run them before opening a pull request.

### Angular app

Verified by CI: `.github/workflows/ci.yml` → job `angular`.

- Runtime: Node.js 22
- Install dependencies: `npm ci`
- Create the environment files from the samples (fake values, enough to build): `for f in src/environments/*.sample; do cp -n "$f" "${f%.sample}"; done`
- Build: `npm run build`
- Start it locally: `npm start`
- Other npm scripts: `ng`, `start:dxgpt`, `start:dxeugpt`, `start:salud-gpt`, `buildDev`, `buildStaging`, `buildProd`, `build:dxgpt`, `build:dxgpt:dev`, `build:dxeugpt`, `build:dxeugpt:dev`, `build:salud-gpt` …

CI does not run automated tests for this repository yet.
`package.json` has a `test` script, but CI does not run it: it may need a database, network access or secrets. Check what it needs before relying on it.

<!-- agents-md:end commands -->

<!-- agents-md:begin common -->

## Working agreement (GitHub Flow)

Every change follows the same flow, whether a person or an agent makes it, locally or in the cloud.

1. **Start from an issue.** If the task has no issue yet, create one with one of the organization's issue templates and fill in every section. Do not open blank issues.
   - Pick the template that fits: 🐛 Bug, 🚀 New feature, ✨ Enhancement, 🛠️ Technical task, 🗺️ Epic or 🔬 Spike.
   - With the GitHub CLI: `gh issue create --template "<template name>" --project "Sprints Foundation 29"`.
   - Every issue must be in the project [Sprints Foundation 29](https://github.com/orgs/foundation29org/projects/1). Issues created from the templates in the web UI are added automatically; issues created with the CLI or the API are not, so pass `--project`.
2. **Create a branch** from the default branch: `<type>/<issue-number>-<short-description>`, for example `fix/123-login-timeout`. Never commit to the default branch: it is protected and only accepts pull requests.
3. **Commit in small steps** with [Conventional Commits](https://www.conventionalcommits.org/) messages: `feat:`, `fix:`, `docs:`, `chore:`, `refactor:`, `test:`.
4. **Open a pull request** that links the issue with `Closes #<number>`. Describe what changed and how you verified it. If the change touches the user interface, add before and after screenshots.
5. **Watch the checks.** Run `gh pr checks --watch`. If a check fails, read the log (`gh run view <run-id> --log-failed`), fix the cause, push again and repeat until every check is green. The work is not done while a check is red.
6. **Do not merge your own pull request** unless a person asks you to. A person reviews and merges.

## Security considerations

- Never commit secrets, tokens, connection strings or real environment files. Only `*.sample` files with fake values are committed; real values live in GitHub environments, Azure Key Vault or local files listed in `.gitignore`.
- Do not add a dependency unless the task needs it. Dependabot keeps dependencies up to date through pull requests.
- Code scanning, secret scanning and Dependabot alerts are enabled. Fix alerts through the same flow: issue, branch, pull request.

## Keeping this file up to date

- **Blocks between `agents-md:begin` and `agents-md:end` markers** are generated from the repository settings and its CI workflow by [foundation29org/.github](https://github.com/foundation29org/.github). Do not edit them here: change the CI workflow or the template, and the next sync updates them.
- **Anything outside the markers belongs to the team that works on this repository.** Add your own sections there when an agent needs something it cannot read from the code, for example where the local secrets come from or which services must be running. The sync never changes them.

<!-- agents-md:end common -->
