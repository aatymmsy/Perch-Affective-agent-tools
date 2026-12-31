# Perch · 栖

**A desktop AI with character, memory, and the ability to get things done.**

[中文](README.md) · [CI](https://github.com/aatymmsy/Perch-Affective-agent-tools/actions/workflows/ci.yml) · [Issues](https://github.com/aatymmsy/Perch-Affective-agent-tools/issues)

![Perch](docs/assets/banner.svg)

Perch is a quiet home for your AI conversations and everyday work. Define a persona, keep meaningful memories, write a diary at the end of a conversation, and work with local files through explicit tool permissions.

Your model. Your records. Your choice of what the agent may do.

![Desktop application](docs/assets/desktop.png)

*Actual application, isolated demonstration data and mock responses. No personal conversations or commercial-model benchmark results are shown.*

## What's new on main (0.4.0)

- Start with your own message using a brief profile or the full preset. Let the character open with a diary detail or a spontaneous topic if you prefer.
- Single asterisks around a thought give it the same subdued color as a parenthetical aside. The original text stays intact.
- The sidebar starts collapsed each time you open or reload the window. Use the chat bubble with a plus next to Temporary Chat to start a conversation.
- Edits appear in the original bubble while the reply generates. Automatic titles follow the selected first message. A failed edit keeps the conversation and your draft.
- Click the bell above the composer and allow browser notifications to get a system alert for each successful reply in regular and temporary chats. Keep the window open. Notifications hide message text and titles. Click a notification to return to the window or click the bell again to mute alerts.
- Reference images accompany the first turn by default. Send them again on demand and inspect the context breakdown and response status.
- Ordinary chat can save up to two memories per turn, including preferences, plans and learning progress. Use “这条别记” to skip extraction for one turn. Detected refusals are excluded.
- Compatible paired clients can sync independent chat spaces, character overrides and diary summaries. Each side keeps its own summary when their coverage differs and neither includes the other.

![Dark theme with muted asides and thoughts above a line of dialogue. Example uses a mock response.](docs/assets/reading-example.png)

## Windows portable package

The download link points to the latest published release. Run the main branch for the changes above.

[Windows download](https://github.com/aatymmsy/Perch-Affective-agent-tools/releases/latest) · [Changelog](CHANGELOG.md)

Install Node.js 24+, extract the archive, and run `栖.exe`. For upgrades, stop the old server and back up the entire `data/` directory. Place a copy in the new app directory. Keep the original backup for rollback.

- Set one shared user profile and a separate reference image for each character. Images are optional, require a vision model and can be up to 10 MB each. Your selected model receives the images when the conversation includes them.
- Import cards, world books and chat history. The active Tavern preset persists across slots and restarts.
- Use the starter in a new conversation. Send an empty message to continue a chat. Edit messages, regenerate replies and revisit earlier branches.
- Optional LAN sync includes progress, the user profile, matching character images and the active preset with compatible paired clients. Enable it only on a trusted network. Sync uses HTTP. This repository ships the desktop app only.

## Start in three commands

Install [Node.js 24+](https://nodejs.org/), then:

```sh
git clone https://github.com/aatymmsy/Perch-Affective-agent-tools.git perch
cd perch
npm start
```

Open **http://127.0.0.1:39781**, configure a Chat Completions compatible endpoint and your own API key, choose a model, then start a conversation. No `npm install` is needed to run the app. The interface is currently Chinese.

On Windows, `启动.cmd` opens an Edge app window; `停止.cmd` shuts down the local service. Closing the window alone does not stop running tasks. The browser UI and server also run on Linux; the native launcher is Windows-only.

Try `npm run demo` at **http://127.0.0.1:39871** for a temporary, key-free demo with fixed mock responses.

## What you get

- **Conversation starters:** let the character speak first without losing your draft or attached images.
- **Continuity:** persona snapshots, short memories, full conversation history, and optional diaries.
- **Useful tools:** text files, directories, local images, and shell commands with visible results.
- **Control:** ask before actions by default, workspace-only mode, or full access.
- **Honest usage:** provider-reported input, output, and cache statistics; unknown stays unknown.
- **Recovery:** stop, retry, and continue truncated output without duplicating the user turn.

Preset connection options include OpenAI, DeepSeek, Kimi, SiliconFlow, Alibaba Cloud, Ollama, LM Studio, and custom endpoints. Tool use and vision depend on the selected model. Native Responses and Anthropic protocols are not implemented.

## Cache-friendly by construction

Version 0.2 orders stable instructions, persona and environment before changing diary and memory references. New sessions with the same persona can reuse a longer exact prefix; diary generation retains the stable instructions. Existing sessions keep their snapshots. Start a new session to use the new layout.

A cold prefix still needs a provider-side cache write. There are no synthetic warmup calls, padding, invented hit rates, or guaranteed first-turn savings. [Cache design and tests](docs/cache-design.md) explain the boundaries.

## Local storage, explicit network use

Records and configuration live in `data/`. There is no built-in account service or telemetry. Cloud model requests send the relevant context and supplied images to your configured provider. A compatible local model can keep inference on your computer.

API keys are currently stored in plaintext local configuration, excluded from space exports. Keep `data/` private. The management server binds to localhost and checks Host, Origin and a page token. Tool permissions are application policy, not an OS sandbox. Text overwrites are backed up; arbitrary shell operations may be irreversible.

Optional environment variables: `PERCH_DATA`, `PERCH_PORT`, and `PERCH_API_KEY`. Stop the server before backing up the whole data directory.

## Development

```sh
npm ci
npm run check
npm test
npx playwright install chromium
npm run test:ui
npm run test:browser
```

CI covers Windows/Linux backend tests, syntax and release checks, Chromium interaction tests, and Windows launcher compilation. Tests use temporary data and mock models. No API keys or paid requests are required.

The application has zero runtime npm dependencies. Playwright is development-only. `npm run build:windows` creates a portable Windows ZIP; Node.js 24+ is still required.

See [contributing](CONTRIBUTING.md), [security](SECURITY.md), and [changes](CHANGELOG.md). If Perch is useful to you, a star, a reproducible bug report, or sharing a real workflow helps the project grow.

Licensed under the repository's existing [MPL-2.0](LICENSE).
