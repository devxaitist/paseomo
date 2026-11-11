# paseomo

OmO Native provider plugin for [Paseo](https://paseo.sh), with a workflow board.

paseomo runs [OmO](https://github.com/code-yeongyu/oh-my-openagent) (the `omo` CLI) as a Paseo agent provider, so you can work with OmO from the Paseo desktop, web and mobile apps.

> Status: early development. The plugin does not work yet.

## What it will do

- Answer OmO's questions and tool permission prompts from Paseo's native cards, on desktop or phone.
- Show the subtasks OmO delegates as subagents under the parent conversation.
- Let OmO use Paseo's tools, such as starting other agents, creating worktrees and running terminals.
- Show OmO workflow runs wave by wave on a board in each workspace, including past runs.

## Requirements

- Paseo 0.15.3 or later
- OmO 5.1.68 or later

## Development

```sh
bun install
bun run ci
```

## License

[MIT](LICENSE)
