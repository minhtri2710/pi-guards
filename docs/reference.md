# pi-guards reference

For people who already use pi-guards and want the details. New here? Start with the [README](../README.md).

- [Words used here](#words-used-here)
- [Which commands ask](#which-commands-ask)
- [Which file changes ask](#which-file-changes-ask)
- [Other tools that are checked](#other-tools-that-are-checked)
- [Your answers](#your-answers)
- [Workers](#workers)
- [Who answers first](#who-answers-first)
- [Always-ask reasons](#always-ask-reasons)
- [Settings](#settings)
- [The calibration log](#the-calibration-log)
- [What is sent to a model](#what-is-sent-to-a-model)
- [Limits](#limits)
- [For extension authors](#for-extension-authors)

## Words used here

- **Flagged**: a call the rules found risky. It runs only after a model or you allow it.
- **Reason**: why it was flagged, such as "pushing to a remote". You see it in the question.
- **Workspace**: the folder Pi, or the worker, runs in.
- **Worker**: an agent started by pi-swarm, pi-teamwork, pi-orchestrator or pi-workflow.
- **Decision model**: a model that picks one of several answers and says how sure it is. It does not chat.

## Which commands ask

The rules read a command the way the shell does. Words inside quotes or a commit message do not count, so `git commit -m 'git push --force'` runs.

### Git

| Asks | Runs |
| --- | --- |
| `git push` with `--force`, `--force-with-lease`, `--delete`, `--mirror`, `--prune`, or a `+` or `:` before a branch | A plain `git push` |
| `git reset` with `--hard`, `--merge` or `--keep`, and `git clean -f` | `git rebase`, `git branch -D` |
| `git reflog expire`, `git gc --prune=now` | `git restore --staged`, switching or creating branches |
| `checkout .`, `checkout [ref] -- path`, `checkout name` where `name` is an existing file or directory, worktree restores, `stash drop/clear`, forced `rm` or `worktree remove`, `update-ref` and `filter-branch` | `checkout name` where no file or directory has that name, unknown git commands |
| Inline `-c`, config edits, computed keys, shell or risky aliases, hooks, helpers, drivers, includes and other settings that load or run code | Reads, ordinary settings like `user.name` or `pull.rebase` (including unset), `alias.st status` |

### Deleting and overwriting

These ask when the target is outside the workspace, is the workspace itself, is `.git`, `.jj` or `.hg`, or cannot be known in advance (`$x`, `src/*`):

- `rm -r` and `rm -f`
- `rsync --delete` and `find -delete`
- `chmod -R`

A named path inside the workspace runs (`rm -rf node_modules`), and so does one directly inside the temp folder (`rm -rf /tmp/abc`).

A command that removes, moves or overwrites an existing file outside the workspace, the temp folder and any repository asks too.

### System changes

- `sudo`, `su` and `doas`
- `dd` and anything that writes to a disk
- `crontab` and `defaults write`
- Writing to a hidden file in your home folder, such as `~/.zshrc`
- Setting a variable that makes another program run code, such as `LD_PRELOAD` or `GIT_SSH_COMMAND`

### Code nobody has read

- A download that is run: `curl … | sh`, or saved first and then run
- Risky commands given to runners (`npx -c`, `uv run`), or visible in a script the command writes and runs
- Text sent into a shell: `echo … | sh`
- A program whose name is only known when it runs: `$x push`

Code written in the command itself (`python3 -c`, `node -e`) and `kill` run without asking.

### Publishing and remote changes

- Packages and images: `npm publish`, `npm unpublish`, `cargo publish`, `uv publish`, `poetry publish`, `docker push`, `docker build --push`
- Scripts named `deploy`, `release` or `publish`
- Servers and clouds: `terraform apply`, `kubectl delete`, `helm upgrade`, and `aws` commands that change something
- GitHub: merging, closing, reopening or locking a pull request; closing, deleting, transferring or locking an issue; changing releases, secrets or variables; workflow runs, and deleting a repository, gist or label
- Data: `docker system prune`, `docker volume rm`, `dropdb`, `redis-cli FLUSHALL`, and `DROP`, `TRUNCATE` or `DELETE FROM` given to a database program
- `curl -X DELETE` to another machine, and `gh api -X DELETE`
- MongoDB `dropDatabase`, `drop` and `deleteMany`, Prisma `migrate reset` or `db push --force-reset`, and Rails or Rake `db:drop` and `db:reset`
- Credential files (private keys, `.env`, cloud credentials, `.netrc`, `.npmrc`, Pi's `auth.json`) and environment dumps sent to another machine by upload options, pipes or input redirects, e.g. `env | curl` or `nc host 80 < .env`

Opening or commenting on a pull request or issue runs. Ordinary JSON requests, Authorization headers using a variable, local reads, `.env.example` and uploads to localhost do not trigger the secret rule.

## Which file changes ask

This covers Pi's `edit` and `write` tools.

| Change | What happens |
| --- | --- |
| A file in the workspace, the temp folder or any git, jj or hg repository | Runs |
| A new file elsewhere | Runs, unless it or its folder is hidden |
| An existing file elsewhere | Asks |
| `.git`, `.jj`, `.hg`, or Pi's own settings (`.pi`, `~/.pi/agent`) | Asks |
| A project file in a worker's worktree, under `.pi/worktrees` | Runs |
| A hidden file or folder in your home folder | Asks |
| A system folder such as `/etc`, or a macOS startup item | Always asks you |

The rows from `.git` down win over the ones above them. The home folder row has one exception: a project that lives deeper inside a hidden home folder can change its own files.

Links are followed. A link in the workspace that leads outside counts as outside.

The path is read as Pi reads it. `~` and `file://` are expanded, and a leading `@` is part of the name. When Pi's `edit` could pick between several spellings of a name, for example with different kinds of spaces, each one is checked.

## Other tools that are checked

| Tool | What is checked |
| --- | --- |
| `powershell` | The command, by the same rules. They know programs such as `git` and `rm`, not PowerShell's own language |
| `pi-background` | The command, like `bash` |
| `teamwork_workflow` | Its test command |
| `swarm`, action `verify` | Every check it would run |
| `generate_image` | Input images outside the workspace, even in another repository |
| `read`, `grep` | [Sensitive files](#sensitive-files), and [your own rules](#your-own-rules) |
| Tools of an MCP server (an outside program that gives Pi more tools) | Workers only: every call, answered by you, unless a server from your own `mcp.json` marks the tool as read-only |

## Your answers

Your main Pi session offers these choices:

- **Deny this time** blocks this call. Esc does the same.
- **Allow** runs it once.
- **Allow `git push` for this session** runs that program again without asking, whatever its arguments. It covers one reason only: if the same program is flagged for another reason, you are asked again.
- **Allow this exact command for this session** appears instead when the call is risky enough, names a protected file, or cannot be read as a simple program.
- **Deny for this session** blocks this exact command until the session ends.

File changes offer no "allow for this session". There is no time limit on a question, and only one is open at a time.

Without the interactive screen (print or JSON mode), a flagged call that no model allows is blocked.

`/guards off` lasts for the session, also after you resume it. A worker's call that is already waiting still needs its answer.

## Workers

![A list of waiting workers above the question about one of them](images/worker.png)

A flagged call from a worker waits before it runs. A list above the editor shows every waiting call, and Pi asks about them one at a time: **Deny**, **Allow** or **Deny with a reason**. Esc denies.

- The call waits as long as needed, also after you close Pi and open the session again.
- The question closes by itself when the call is answered elsewhere, for example on pi-swarm's board, or when the worker is stopped.
- Without the interactive screen, your main agent is told about the waiting call. Open the session in interactive Pi to answer it.

Workers have no "for this session" choices.

## Who answers first

Without any setup, every flagged call comes to you. With models, the order for every call but a worker's [MCP call](#mcp-calls) and the read of a [sensitive file](#sensitive-files) is:

1. **The decision model** judges the call. If it finds it routine and is sure enough, the call runs. The default is TypeSafe's Jev, used when `TYPESAFE_API_KEY` is set.
2. **A chat model** looks next, and also reads what you asked for:
   - the *review model*, if the decision model said "ask";
   - the *guard model*, if the decision model gave no answer, for example because there is no key or it failed.
3. **You** decide the rest. The question shows what the models said.

No model can block a call. A failure, an unclear answer, or no answer within 30 seconds (10 for the decision model) leaves the call to you. A command longer than 8,000 characters is never judged by a model.

If a chat model you chose is missing or fails, you get a notice. Neither chat model is set by default.

## Sensitive files

What an agent reads goes to its model's provider. So reading a file that is named like a secret asks you, and no model sees or clears the question, also with `/guards always-ask models`. Without the interactive screen your main session's call is blocked, and a worker's waits.

- Files: `.env` and `.env.*`, `.netrc`, `.npmrc`, `.pypirc`, `.git-credentials`, private ssh keys, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `auth.json` (Pi's own too), `mcp-auth.json`, `credentials.json` and service account files.
- Folders: `.ssh`, `.aws`, `.gnupg`, `.kube`, `.docker`, `.config/gcloud` and `.config/gh`.

`.env.example`, `.env.sample`, `.env.template` and public keys do not ask.

This covers `read`, `grep` when its path or glob names such a file, and shell commands that visibly read one: `cat`, `head`, `grep`, `jq`, `sed` and similar, `git show HEAD:.env`, `< .env`, and copying one to another name. Calls from code mode scripts are checked the same way. Listing names (`ls ~/.ssh`) and using a key (`ssh host`) do not ask.

To read one without a question, allow it: `read(~/.kube/config)` in [your own rules](#your-own-rules).

## Always-ask reasons

By default these come to you, and no model sees them:

- privilege escalation, such as `sudo`
- disk or system commands
- writing a system or startup file
- piping a download into a shell
- sending secrets to another machine

To let the models judge these as well, use `/guards always-ask models`. You still get what they do not allow.

All other reasons may be cleared by a model, including pushes, publishing, your shell settings and Pi's own settings. That is a deliberate choice of this package.

## MCP calls

Only you answer a worker's MCP call. No model sees or clears it, also with `/guards always-ask models`. An `allow` in [your own rules](#your-own-rules) can answer it for good, for a server from your own `mcp.json`.

A tool its server marks as read-only runs without asking, but only when the server is defined in `mcp.json` in your Pi agent folder (`~/.pi/agent`). A server that a project's `.pi/mcp.json` defines, or replaces under the same name, is always asked about. A project entry that only changes `enabled`, `exposure` or `toolExposure` of your server does not replace it.

Your answer holds for the server as it is defined when you give it. If its definition in `mcp.json` changes while a call waits, the old answer does not count. The waiting call ends without running, and you are asked again when the worker repeats it. A call to a server that is not connected does not run and asks nothing.

## Your own rules

Rules settle a call for good, before any model and before the checks above. Put them in `~/.pi/agent/pi-guards.json`:

```json
{
  "permissions": {
    "deny": ["bash(git push --force *)", "read(~/.ssh/**)"],
    "ask": ["bash(npm publish *)", "mcp__github__*"],
    "allow": ["bash(git push *)", "edit(~/notes/**)"]
  }
}
```

Deny wins over ask, and ask over allow. The order in the file does not matter.

| List | What happens |
| --- | --- |
| `deny` | The call is blocked and the agent is told which rule did it. No model, question or session choice clears it |
| `ask` | You are asked every time. No model sees the call. Without the interactive screen your main session's call is blocked and a worker's waits |
| `allow` | The call runs without a question and without a model |

| Rule | Matches |
| --- | --- |
| `bash(git push *)` | A shell command. `*` is any text, and a final ` *` also covers the command without arguments. Without `*` the whole command must be equal |
| `edit(~/notes/**)` | Changing a file, with `edit` or `write` |
| `read(~/.ssh/**)` | Reading a file, with `read`, `grep` or as an image |
| `mcp__server__tool`, `mcp__server__*` | A tool of an MCP server. The tool part is required. This is the only way a rule reaches your main session's MCP calls |

In a path, `*` stays within one folder and `**` crosses folders. A path starts with `/` or `~/`, or is relative to the project. Links are followed.

**Deny and ask are wide.** A `bash` rule holds when any command in the call matches, also behind `git -C`, `timeout`, `sudo`, `bash -c` or `&&`. `edit` and `read` rules also hold for files a shell command visibly changes or reads. A command too hidden to check, such as `$G push` or one with an unclosed quote, asks you when you have such rules. Operands are not guessed: a rule does not see a file or word that comes from a variable, a wildcard, a form such as `~user` or the input, such as `cat "$f"`.

**Allow is narrow.** It runs a command only where, and with what, the rule shows. Every flagged command in the call must match, as written, and anything pi-guards does not know keeps the question. An allow never clears:

- an [always-ask reason](#always-ask-reasons)
- a command that runs outside the project, or in a folder that is not known: after `cd ../other`, `cd "$d"`, `cd ~+/x`, `cd -` or `popd`. `cd sub && git push` is fine, but `cd sub && cd ..` asks: the first `cd` may fail
- a command that cannot be fully read: one with a variable, a wildcard, or text run by another program such as `bash -c`
- code from a here-document, the input or an option, such as `node -e`, `make -f -` or `git -c alias.x=!cmd x`. Other git settings given in the command, such as `-c core.sshCommand=cmd`, `core.pager`, `credential.helper` or `--config-env`, do run under a wide rule such as `bash(git *)`
- a call that runs a substitution (`$(...)`), or that may change the shell the command runs in: it sets a variable (`A=1 npm publish`, `read`, `for`, `$((...))`), defines a function, or uses a shell builtin such as `source`, `alias` or `trap`. `echo`, `printf`, `test`, `[`, `set -euo pipefail` and similar are fine, and so is any other program
- a call that writes to a computed path, or outside the project and the temp folders, unless an `edit` rule allows that file
- the read of a [sensitive file](#sensitive-files), unless a `read` rule allows it. A `bash` rule is not enough
- a shell command that changes a home config file, Pi's project settings or `.git`. Use an `edit` rule for those files
- a change to a `pi-guards.json` that holds rules, also through a link, in the file it links to, or by a git command that names it or its folder. A git command for the whole tree is not seen as such a change: `git checkout branch`, `git checkout -f`, `git reset --hard` and `git clean` may remove or replace the file
- a call to an MCP server that a project defines or replaces

A rule shows the command, not what the command reads from its input, its files or its settings. An allowed `make deploy` or `npm publish` follows the `Makefile` or `.npmrc` it finds, also when the same call or an earlier one changed it; the same goes for a git remote, a kubectl or docker context and a terraform workspace.

**A project** can have its own `.pi/pi-guards.json` with `deny` and `ask`. An `allow` there has no effect, and you are told. Workers follow the rules of the project your session is open in, whatever folder they work in. A relative path then counts in both folders.

**A mistake never loosens the guards.** You are told about every rule or file that cannot be read, a rule over 500 characters included. If it might have denied something, every call asks until you fix it. A broken `allow` rule allows nothing.

Rules are read when a session starts. `/guards off` turns them off too.

## Settings

![The settings dialog: the current value of each setting, then the list of settings to change](images/settings.png)

`/guards` opens the settings. Each one also has a command, and a key in `~/.pi/agent/pi-guards.json`:

| Command | Key | Default |
| --- | --- | --- |
| `/guards agent provider/id` or `off` | `agentModel` | none |
| `/guards review provider/id` or `off` | `reviewModel` | none |
| `/guards decision provider/id` or `default` | `decisionModel` | `typesafe/jev-latest` |
| `/guards always-ask person` or `models` | `judgeAlwaysAsk` | `false` (person) |
| `/guards threshold 0.6` | `decisionThreshold` | `0.6` |
| `/guards calibration on` or `off` | `calibrationLog` | `false` |

The threshold is how sure the decision model must be, above 0 and up to 1. A higher number means more questions.

A command takes effect at once. A change you make in the file is read when a session starts.

```json
{
  "agentModel": "anthropic/claude-opus-5-5",
  "decisionThreshold": 0.7
}
```

## The calibration log

Turn this on to see how the decision model scores your real commands before you change the threshold. It is off by default.

Each judged command adds one line to `~/.pi/agent/pi-guards-calibration.jsonl`, a file only you can read. The line holds the time, the tool, the reason, the scores, the result and who decided. The command is cut to 200 characters and known kinds of passwords and keys are masked. Masking can miss a secret, so check the file before you share it.

## What is sent to a model

| Model | Receives |
| --- | --- |
| Decision model | The command, the reason, the folder, and what a deletion would hit |
| Guard and review models | The same, plus your latest messages (for a worker, its task) |

For a file change they see only `edit <path>` or `write <path>`, not the content. Comments in a command are removed first, so the agent cannot use them to persuade a model.

The cost of these calls is counted in your session.

## Limits

- pi-guards reads commands; it does not contain them. It is a safety net, not a sandbox. Global installs, package runners like `npx` and `uvx`, and writing and running a script do not ask by themselves. Existing aliases, unknown git subcommands, programs and project scripts are not inspected. Any of them can do anything your account can.
- Some losses do not ask: local cleanup can discard work, and so can `git checkout name` without `--` for a file already deleted from disk, or for a pattern or a computed name. The name is looked up where the command runs, after a visible `cd` or `git -C`, so a branch named like a file there asks too. The secret rule recognizes common file names and visible data flows, not contents or arbitrary program behavior.
- Input given to a script file or to code on the command line counts as its data, even where that program runs it, as `python3 manage.py shell` does.
- A command too complex for the rules to follow is flagged, not trusted.
- Sensitive files are known by name. A search over a whole folder, a program or script that opens one itself, `source .env`, and a secret under an ordinary name do not ask.
- A file or link that is swapped between the check and the change is not noticed.
- If a command's own path goes through a link and then `..` (`link/../file`), the command rules can judge a different file from the one the shell opens.
- The "read-only" mark of a server from your own `mcp.json` is taken on trust.
- An MCP call that waits for you ends if its server is not connected when Pi reopens; the worker can call again.
- An answer to an MCP call is tied to the server's definition, not to the contents of the program it starts, what a remote server does, the values of the environment variables it names, or the account signed in.

## For extension authors

An extension that runs workers can put these guards on them. The contract is `GuardsHost` in `@minhtri2710/pi-durable-shared/guards-host`, and `guards()` from the same module returns it, or `undefined` when pi-guards is not installed.

- Install `extensions(host)` in your Harness, then call `opened` and `closed`.
- Pass `untrustedPrefixes` if your extension writes messages to its workers. Messages that start with one of them are not taken as the user's wishes.
- To show waiting calls in your own view, use `pending`, `subscribe` and `decide`. While `watch` is held, pi-guards does not ask about your calls itself.

pi-guards only decides whether a call may run. Reviewing and testing a worker's result is up to your extension.
