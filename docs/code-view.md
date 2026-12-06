# Code page

See what changed in your repos from a phone: each repo's uncommitted changes, their diffs, and a file browser, served by the dashboard at `/code`. Read-only. The agent edits files with full permissions, so being able to check what it touched without opening a laptop matters.

## What it shows

| Page | Shows |
|---|---|
| `/code` | One row per repo: branch, how many files changed (+/− lines), last commit (amber when there are changes and it is over 3 days old; the Inbox lists repos with changes too) |
| `/code/<repo>` | The changed files: **M** modified, **A** added, **D** deleted, **N** new and not added to git, **!** conflict; staged changes are marked in the tooltip. Grouped by folder (first two folders), closed when there are more than 30 changes |
| `/code/<repo>/diff?path=` | The change against the last commit (staged and unstaged together), line numbers, wrapped for a phone. A new file shows as all added lines. First 2,000 lines |
| `/code/<repo>/files?path=` | A folder: subfolders, files, and which of them changed |
| `/code/<repo>/file?path=` | A file with line numbers (up to 512 KB; binary files are named, not shown); `#L12` jumps to line 12. **Markdown** (`.md`, `.markdown`) shows **formatted** by default: frontmatter as a table, headings, paragraphs, nested and numbered lists, tables, code blocks; relative links open in the Code page (never outside the repo); raw HTML shows as text. **Source** (`&view=source`) is the numbered lines; a `#L12` link and search hits open it |
| `/code?q=`, `/code/<repo>?q=` | **Search** every repo (box on `/code`) or one (box on its page and folders): file names containing the text, and lines containing it (case-insensitive, literal, 5 per file, 200 in all), each linked to its line. Binary files are skipped |

**On a session's page.** A **Files changed** card lists each file the session's edit tools (Write, Edit, MultiEdit, NotebookEdit) wrote, most recently edited first. A file with an uncommitted change shows its badge and +/− lines and opens its diff; one with no change now (committed since, or the edits undone) shows ✓ and opens the file; one ignored by git, or outside these repos, is named only. Files changed by shell commands or MCP tools aren't known there: see the repo's page.

The same paths answer JSON (`Accept: application/json`) for tools. `GET /code` returns every repo's status.

**Ask.** A diff or file page has a box to ask about it, and a repo's page one to ask about all its changes (Claude gets the list of changed files and reads the diffs itself, read-only). It opens a new `Run` thread on the dashboard in the repo's project and starts a conversation there, then takes you to its page; Claude also gets the diff. Asking needs the browser unlocked on `/unlock` (the approvals key), like deciding approvals.

## Configuration

Host `config.yaml`. Without a `code` block, every project's repo is shown.

```yaml
code:
  enabled: true                 # default
  repos:                        # default: the projects
    - path: ~/Projects/shop
    - path: ~/Projects/tara-agent
      askIn: shop               # a repo that isn't a project: the project "Ask" starts its thread in
      title: tara-agent
    - path: ~/Projects/site
      gitDir: ~/git-copies/site.git   # git data somewhere else (see below)
  exclude: ['**/.env*', '**/*.pem', '**/*.key']   # default: never listed, shown or diffed
```

A repo that is a project takes its name and title from `.tara/config.json`; others use the folder name.

## How it reads git

- Git runs as the tara-agent user with `GIT_OPTIONAL_LOCKS=0` and a **private copy of the index** in `<stateDir>/code/`. It never writes to the repo or its git data, and never runs hooks, external diff tools or text conversion.
- The copy is refreshed from the repo's index whenever that changes (a commit, a stage), and refreshed against the working tree, so later checks only hash files that changed. Results are kept for 15 seconds.
- **Git data elsewhere (`gitDir`).** The working tree can come from one machine and the git data from another. Example: code is edited on a laptop and synced to the server without `.git` (Mutagen with `--ignore-vcs`); add a second, one-way session that copies the laptop's `.git` to the server, and point `gitDir` at the copy:
  ```sh
  mutagen sync create --name=site-git --mode=one-way-replica --no-ignore-vcs \
    --default-file-mode=0640 --default-directory-mode=0750 --default-group-beta=<group tara-agent is in> \
    --ignore='*.lock' --ignore='fsmonitor--daemon*' \
    ~/Projects/site/.git server:~/git-copies/site.git
  ```
  The page then shows the same changes as `git status` on the laptop, plus anything edited on the server, even while the laptop is off. Files the sync doesn't copy but git tracks would show as deleted: add them to `exclude`.

## Safety

- Only files git lists are served or searched: tracked, or untracked and **not ignored**. Ignored secrets (sessions, tokens, `node_modules`) never are; `exclude` hides tracked ones too.
- Paths are relative to the repo; `..`, absolute paths and anything in `.git` are refused, and so is a symlink that resolves outside the repo.
- The pages sit behind the dashboard's `allowFrom` and `TARA_HTTP_TOKEN` like every other page. Source code is sensitive: keep `allowFrom` to your own network.
- Asking starts a Claude conversation, so it needs the unlock cookie from another device, as decisions do.

## Code

- `src/code/repo.ts`: `RepoReader` (status, files, tree, read, diff, search with `git grep --untracked`), path checks, `codeReaders()` from the host config
- `src/http/code.ts`: the pages
- `src/http/routes/code.ts`: the API, and `POST /code/<repo>/ask`; `src/http/routes/pages.ts`: the page routes; `src/agent.ts` wires Ask to a new dashboard thread and the session manager
- Tests: `test/code.test.ts` (a real temp repo: every change kind, ignored and excluded files, traversal, a symlink out, a copied git dir left untouched, search, pages, Ask)
