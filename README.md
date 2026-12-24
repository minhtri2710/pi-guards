# pi-guards

pi-guards makes Pi stop and ask you before it runs a command or changes a file that would be hard to undo.

![The question pi-guards asks before a forced git push, with the choices Deny this time, Allow, Allow git push for this session and Deny for this session](docs/images/ask.png)

Pi normally runs every command its model writes without asking. With pi-guards, everyday work still runs straight away, and only the risky calls wait for you.

## What you can do with it

- **Catch the dangerous commands.** You are asked before a forced push, sending a private key or environment dump to another machine, a deletion outside your project, `sudo`, publishing a package, or running a script straight from the internet.
- **Protect the files that matter.** Changes to system files, your shell settings and `.git` ask first. So does overwriting a file outside your project, unless it is in a git repository.
- **Work without constant questions.** Tests, builds, normal edits, a plain `git push` and cleaning up inside the project do not ask.
- **Answer once.** Allow a program such as `git push` for the rest of the session, or refuse one exact command.
- **Guard your workers too.** Agents started by [pi-swarm](https://github.com/minhtri2710/pi-swarm), [pi-teamwork](https://github.com/minhtri2710/pi-teamwork), [pi-orchestrator](https://github.com/minhtri2710/pi-orchestrator) and [pi-workflow](https://github.com/minhtri2710/pi-workflow) wait for your answer as well.
- **Let a model answer the routine ones.** This is optional and needs a key or a setting.

## Install

You need Pi 1.11 or newer and Node 22.18 or newer.

```sh
pi install https://github.com/minhtri2710/pi-guards
```

Restart Pi. The guards are now on.

## Try it

Ask Pi:

```text
Run sudo ls
```

The question appears before anything runs. **Deny this time** is already selected, so pressing Enter by accident, or Esc, never allows a command. Pi is told that you refused.

When a worker asks, you can also refuse with a reason, which the worker reads:

![A worker of a swarm asks to delete a folder outside the project, with the choices Deny, Allow and Deny with a reason](docs/images/worker.png)

## Fewer questions

A model can look at each risky call first and let the routine ones through. It cannot block anything: what it does not allow comes to you. A worker's call to an MCP server tool always comes to you, unless a server from your own `mcp.json` marks the tool as read-only or your own rules allow it.

The quickest way is TypeSafe's Jev, a small model made for yes-or-no decisions. It is used whenever `TYPESAFE_API_KEY` is set when Pi starts. You can also use a chat model you are signed in to, with `/guards agent provider/id`.

`sudo`, disk and system commands, changes to system files, downloads piped into a shell, and uploads of credentials or an environment dump still come to you, unless you change that setting.

To settle a call for good, write a rule in `~/.pi/agent/pi-guards.json`: `deny`, `ask` or `allow` for commands, files and MCP tools, such as `bash(git push *)`. See [Your own rules](docs/reference.md#your-own-rules).

## Commands

| Type | What it does |
| --- | --- |
| `/guards` | Show and change the settings |
| `/guards off`, `/guards on` | Turn the guards off or on for this session |
| `pi --guards-off` | Start a session with the guards off |

## Good to know

- **It is a safety net, not a sandbox.** It reads the command, not what a program does once it runs. It checks visible commands, including risky text written to a script and run. It does not inspect installed aliases, packages, programs or project scripts. Package runners, global installs and unknown git subcommands do not ask by themselves.
- **Some losses do not ask.** Worktree restores, explicit checkout paths and dropping a stash ask. `git checkout name` asks when `name` is an existing file or directory, even if a branch has that name; a deleted file's name is not recognized and runs. Local project cleanup, `git branch -D` and `git rebase` run without asking.
- **Without the interactive screen, risky calls are blocked** unless a model allows them. This applies to Pi's print and JSON modes. A worker's call waits until you open the session again.
- **Reading a secret asks you.** Files such as `.env`, private keys and `~/.aws/credentials` always come to you first, unless you allow them with a rule.
- **Models see your commands.** If you turn one on, risky commands go to its provider. A chat model also gets your recent messages.

The full list of what asks, and every setting, is in the [reference](docs/reference.md).
