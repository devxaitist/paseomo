# paseomo

OmO Native provider plugin for [Paseo](https://paseo.sh), with a workflow board.

paseomo runs [OmO](https://github.com/code-yeongyu/oh-my-openagent) (the `omo` CLI) as a Paseo agent provider, so you can work with OmO from the Paseo desktop, web and mobile apps.

> Status: early development. Tested with Paseo 0.20.1 and OmO 5.1.101 on macOS.

## What it does

- Answer OmO's questions from Paseo's native cards.
- Send images and attachments (pull requests, issues, review comments, uploaded files) with a prompt. OmO gets attachments as text in the format Paseo uses for text-only providers, and uploaded files by path.
- Keep Ultrawork on for an agent with a toggle in the composer. OmO then gets `ulw` in front of each message that does not start with a command or a skill.
- Show the subtasks OmO delegates as subagents under the parent conversation.
- Let OmO use [Paseo's tools](https://paseo.sh/docs/mcp) for agents, workspaces and terminals. Paseo 0.19 and later turn them on by default (`daemon.tools.enabled`). On earlier versions, turn them on with `daemon.mcp.injectIntoAgents`. On Paseo 0.20 and later, OmO cannot use them to start agents of other providers, such as Claude Code or Codex, or to create schedules, because Paseo checks the calling agent's permission mode and paseomo gives OmO agents no permission mode.
- Show OmO workflow runs wave by wave on a board in each workspace, including past runs.
- On Paseo 0.18 or later, ask OmO for its model list only when Paseo has no cached list or the `omo` executable changes, not on Paseo's 30-minute refresh timer. After you change OmO's models, refresh the list in Paseo's provider settings.

## Requirements

- Paseo 0.16.0 or later, with **Enable plugins** turned on under **Settings → Plugins**.
- OmO 5.1.68 or later on the machine that runs the Paseo daemon, signed in to the model providers you want OmO to use. `omo --version` should work in a terminal there.
- npm on the daemon's command path. Paseo runs `npm ci --omit=dev --ignore-scripts` to install paseomo's one runtime dependency, `ts-pattern`.

## Install

```sh
paseo plugin add git:devxaitist/paseomo
```

Or paste `git:devxaitist/paseomo` into **Settings → Plugins → Plugin source** and select **Install plugin**.

Installing a plugin means trusting its code: the server code runs on the daemon host with your user's access, and the client code runs inside Paseo. After the install, `paseo plugin ls` shows `paseomo` as `running`, and `paseo provider ls` lists `omo`.

To update, run `paseo plugin update paseomo`.

## Where your data goes

paseomo starts `omo` on the daemon host and gives it your prompts, images and attachments. OmO sends them, with tool results, to the model providers you configured in OmO. paseomo talks to OmO only through the `omo` process and OmO's local sockets, and makes no network requests of its own. To show subtasks and the board, it reads OmO's session and workflow files on the daemon host.

## Development

```sh
bun install
bun run ci
```

`bun run check:real-omo -- --model openai/gpt-6.2-sol` checks every feature above against a real OmO in a temporary Paseo daemon. See [AGENTS.md](AGENTS.md#verification) for what it needs.

## License

[MIT](LICENSE)
