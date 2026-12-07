paseomo adds OmO Native, the `omo` coding agent from oh-my-openagent, as an agent provider in Paseo. It is in early development and has been tested with Paseo 0.19.3 and OmO 5.1.101 on macOS.

You answer OmO's questions from Paseo's cards, send images and attachments with a prompt, keep Ultrawork on with a toggle in the composer, follow the subtasks OmO delegates as subagents, and watch OmO workflow runs wave by wave on a board in each workspace. OmO can use Paseo's tools as well. Paseo 0.19 and later turn them on by default (`daemon.tools.enabled`). On earlier versions, turn them on with `daemon.mcp.injectIntoAgents`.

It needs Paseo 0.16.0 or later. It also needs OmO 5.1.68 or later installed on the daemon host, signed in to the model providers you want OmO to use. Installing from Git needs npm on the daemon's command path, because Paseo installs paseomo's one runtime dependency, `ts-pattern`, from the committed lockfile.

paseomo starts `omo` on the daemon host and gives it your prompts, images and attachments. OmO sends them, with tool results, to the model providers you configured in OmO. paseomo talks to OmO only through the `omo` process and OmO's local sockets, and makes no network requests of its own. To show subtasks and the board, it reads OmO's session and workflow files on the daemon host.
