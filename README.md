# Claude Status for VS Code

See if Claude is up without leaving your editor. Claude Status puts the live status of Claude (and any other Statuspage-powered service) in your VS Code status bar, and tells you when something breaks or recovers.

## Features

- **Live status in the status bar.** Turns yellow on degraded performance and red on an outage.
- **Smart polling.** Checks every 5 minutes, then every 30 seconds while an incident is active.
- **Notifications.** Get alerted on outages, recoveries, and maintenance scheduled within the next 24 hours.
- **Component details.** Click the status bar item to see each component (Claude API, Claude Code, claude.ai and so on).
- **Uptime tracking and incident history.** See recent incidents and how reliable each provider has been.
- **Multiple providers.** Add OpenAI, GitHub or any other Atlassian Statuspage URL and watch them all together.

## Commands

| Command | What it does |
| --- | --- |
| `Claude Status: Refresh` | Check status right now |
| `Claude Status: Open Status Page` | Open status.claude.com |
| `Claude Status: Recent Incidents` | Browse incident history |
| `Claude Status: Filter Components` | Choose which components to watch |

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `claudeStatus.pollingIntervalSeconds` | `300` | How often to check. Drops to 30s during incidents. |
| `claudeStatus.notifications.enabled` | `true` | Desktop notifications on status changes |
| `claudeStatus.notifications.onDegraded` | `true` | Notify on degraded performance or outages |
| `claudeStatus.notifications.onRecovered` | `true` | Notify when a service recovers |
| `claudeStatus.notifications.onMaintenance` | `true` | Notify about maintenance in the next 24h |
| `claudeStatus.filteredComponents` | `[]` | Only watch these components. Empty means all. |
| `claudeStatus.statusBar.format` | `icon-label` | What the status bar item shows |
| `claudeStatus.statusBar.alignment` | `right` | Left or right side of the status bar |
| `claudeStatus.providers` | `[]` | Extra providers, e.g. `{ "name": "OpenAI", "url": "https://status.openai.com" }` |

## Build from source

```bash
npm install
npm run compile
npx vsce package   # creates claude-status-x.y.z.vsix
code --install-extension claude-status-*.vsix
```

## Tech

TypeScript and the VS Code extension API. No runtime dependencies. Status data comes from the public Statuspage API.
