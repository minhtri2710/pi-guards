# pi-guards

pi-guards makes Pi stop and ask you before it runs a command or changes a file that would be hard to undo.

![The question pi-guards asks before a forced git push, with the choices Deny once, Allow once, Allow git push for this session with any arguments, Always allow this exact command in this project, Create a rule and Deny for this session](docs/images/ask.png)

Pi normally runs every command its model writes without asking. With pi-guards, everyday work still runs straight away, and only the risky calls are checked, by a model or by you.

## What you can do with it

- **Catch the dangerous commands.** A forced push is stopped until you want it. So is sending a private key or environment dump to another machine, a deletion outside your project, `sudo`, publishing a package, or running a script straight from the internet.
- **Protect the files that matter.** Changes to system files, your shell settings and `.git` ask first. So does overwriting a file outside your project, unless it is in a git repository.
- **Work without constant questions.** Tests, builds, normal edits, a plain `git push` and cleaning up inside the project do not ask.
- **Answer once.** Allow a program such as `git push` for the rest of the session, or refuse one exact command.
- **Guard your workers too.** Agents started by [pi-swarm](https://github.com/minhtri2710/pi-swarm), [pi-teamwork](https://github.com/minhtri2710/pi-teamwork), [pi-orchestrator](https://github.com/minhtri2710/pi-orchestrator) and [pi-workflow](https://github.com/minhtri2710/pi-workflow) wait for your answer as well.
- **Let a model answer the routine ones.** It reads the call and what you asked for, and comes to you when it is unsure.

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

The question appears before anything runs, unless the judge finds that you asked for exactly this. **Deny once** is already selected, so pressing Enter by accident, or Esc, never allows a command. Pi is told that you refused.

When a worker asks, you can also refuse with a reason, which the worker reads:

![A worker of a swarm asks to delete a folder outside the project, with the choices Deny, Allow once, Always allow this exact command in this project, Create a rule and Deny with a reason](docs/images/worker.png)

## Fewer questions

A chat model, the AI judge, looks at each risky call first. It lets routine work through, asks you when it is unsure, and blocks what your list of forbidden things names. It also reads what you typed, so "force-push feat/x to origin" is enough for that one push, and "finish the release" is not.

The judge is Claude Sonnet through [pi-claude-code](https://github.com/minhtri2710/pi-claude-code). Pick another model you are signed in to with `/guards judge provider/id`, or answer everything yourself with `/guards judge off`. If the judge is not available, the calls come to you.

Tell it in plain words what is forbidden, what needs you, what is fine and what you trust, in `~/.pi/agent/pi-guards.json`. See [What the judge goes by](docs/reference.md#what-the-judge-goes-by).

To save time on routine calls, `/guards decision on` puts TypeSafe's Jev, a small and fast model, in front of the judge as a **fast pre-check**. It needs `TYPESAFE_API_KEY` and can only let calls through, never block.

To settle a call for good, add a rule with `/permissions`: **Block**, **Ask me** or **Allow** for commands, files and MCP tools, such as the command `git push *`. In the file these are `deny`, `ask` and `allow`. **Always allow** in the question itself saves such a rule for this project: for exactly that command, or for the MCP tool or server a worker calls. **Create a rule…** there fills in a wider one, such as `git push *`, for you to check. A project's own `allow` rules hold only after you accept them in `/permissions`. See [Your own rules](docs/reference.md#your-own-rules).

A worker's call to an MCP server tool always comes to you, unless a server from your own `mcp.json` marks the tool as read-only or your own rules allow it.

## Commands

| Type | What it does |
| --- | --- |
| `/guards` | Show and change the settings |
| `/permissions` | Show, add and remove your rules, and accept those of a project |
| `/guards off`, `/guards on` | Turn the guards off or on for this session |
| `pi --guards-off` | Start a session with the guards off |

## Good to know

- **It is a safety net, not a sandbox.** It reads the command, not what a program does once it runs. It checks visible commands, including risky text written to a script and run. It does not inspect installed aliases, packages, programs or project scripts. Package runners, global installs and unknown git subcommands do not ask by themselves.
- **Some losses do not ask.** Worktree restores, explicit checkout paths and dropping a stash ask. `git checkout name` asks when `name` is an existing file or directory, even if a branch has that name; a deleted file's name is not recognized and runs. Local project cleanup, `git branch -D` and `git rebase` run without asking.
- **Without the interactive screen, risky calls are blocked** unless a model allows them. This applies to Pi's print and JSON modes. A worker's call waits until you open the session again.
- **Reading a secret asks you.** Files such as `.env`, private keys and `~/.aws/credentials` always come to you first, unless you allow them with a rule.
- **The judge sees your commands.** Risky commands, your recent messages and the project's `AGENTS.md` go to its provider. `/guards judge off` stops that.

The full list of what asks, and every setting, is in the [reference](docs/reference.md).
