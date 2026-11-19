# paseomo

OmO Native provider plugin for [Paseo](https://paseo.sh), with a workflow board.

paseomo runs [OmO](https://github.com/code-yeongyu/oh-my-openagent) (the `omo` CLI) as a Paseo agent provider, so you can work with OmO from the Paseo desktop, web and mobile apps.

> Status: early development. Tested with Paseo 0.16.1 and OmO 5.1.78 on macOS.

## What it does

- Answer OmO's questions from Paseo's native cards.
- Send images and attachments (pull requests, issues, review comments, uploaded files) with a prompt. OmO gets attachments as text in the format Paseo uses for text-only providers, and uploaded files by path.
- Keep Ultrawork on for an agent with a toggle in the composer. OmO then gets `ulw` in front of each message that does not start with a command or a skill.
- Show the subtasks OmO delegates as subagents under the parent conversation.
- Let OmO use [Paseo's tools](https://paseo.sh/docs/mcp) for agents, workspaces and terminals, once Paseo tools are turned on for agents (`daemon.mcp.injectIntoAgents`, off by default).
- Show OmO workflow runs wave by wave on a board in each workspace, including past runs.

## Requirements

- Paseo 0.16.0 or later
- OmO 5.1.68 or later

## Development

```sh
bun install
bun run ci
```

## License

[MIT](LICENSE)
