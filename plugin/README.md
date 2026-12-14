# Apple Reminders Kanban

Turn Apple Reminders into a Kanban board in Hermes Desktop, where you can hand a task to Hermes and review the result.

![Reminders in the Hermes sidebar, with one card in progress and one checked off][hero-image]

<details>
<summary><strong>Watch the 65-second demo</strong></summary>

https://github.com/user-attachments/assets/72257989-64f8-47c0-b5c2-9c2fb4390efd

[Open the video][demo-video-url] · [Download the MP4](/docs/media/demo.mp4?raw=true)

</details>

In the demo, Hermes asks “Which blue?” Watch what happens when you answer “Navy, please.” The recording uses plugin beta.3 in Hermes Desktop, an Apple Reminders test list, and real scheduled jobs. A scripted model supplies the replies.

## From a reminder to a result

Choose which Apple Reminders lists to show. Edit a title, note, due date, priority, or list on the board and the change saves back to Apple Reminders. Filter the board to see your own tasks, delegated work, or recurring reminders.

1. **Delegate a card.** Open a reminder in **To do** and choose **Delegate**, or move it to **Ready for Agent**. Turn on **Agent pickup** when you want Hermes to start queued tasks.
2. **Follow the work.** The running Hermes gateway picks up the card in its own Hermes chat and moves it to **In progress**. If Hermes asks a question, the card moves to **Needs you**. Open it, type your reply, and send it back.
3. **Review the result.** The card returns to **Needs you**. Ask for changes or choose **Accept**. Accepting checks off the original reminder in Apple Reminders and moves the card to **Done**.

For a repeating reminder, you can delegate one occurrence or every due occurrence. Each result still comes back for review.

## Install on your Mac

Use macOS 14 or later, Hermes Desktop with Hermes 0.23.6 or later, and Apple's Xcode Command Line Tools. Open Terminal to install the plugin from the [Hermes Marketplace](https://hermes-agent.nousresearch.com/marketplace/reminders-kanban).

```sh
hermes plugins install reminders-kanban --enable
hermes plugins doctor reminders-kanban
```

<details>
<summary>Install from a clean Git checkout</summary>

These commands fetch the beta.7 source and install the built plugin on your Mac.

```sh
git clone --branch v0.1.0-beta.7 --depth 1 https://github.com/nicolasdmolina/hermes-reminders-kanban-plugin.git
cd hermes-reminders-kanban-plugin
hermes plugins install "file://$PWD#plugin" --ref "$(git rev-parse HEAD)" --enable
hermes plugins doctor reminders-kanban
```

Hermes identifies the local checkout as a custom source. A successful doctor check reports two registered tools.

</details>

In Hermes Desktop, open **Capabilities > Plugins** and enable **Reminders Kanban**. Rescan if it hasn't appeared yet. Open **Reminders** in the sidebar, choose **Set up Reminders access** if prompted, and allow access in macOS. Select your lists and preview the board.

## What runs on your Mac

Open **Pickup** on the board to choose which Mac starts new cards, which lists it picks up from, and how many tasks it runs at once. Under **New tasks**, choose a model and reasoning level or keep your Hermes profile’s defaults. Each Mac saves its own choices. Work already underway stays in its original chat on the Mac that started it.

Delegated titles, notes, and replies go to the model provider for that chat. Each task runs in its own Hermes chat. The plugin checks the profile’s unattended approval settings before sending a turn. Keep the gateway running for background work. Turning pickup off stops new automatic starts.

Files and pictures you attach go to the task’s Hermes chat and may reach its model provider. If you dictate a reply, Hermes sends the recording to the speech service selected in your profile. That service may run locally or online.

While Hermes works, you can queue a message or steer the current reply from the card. Open the full chat to continue in the same conversation.

The board reads the task’s chat history from the Hermes profile. When a task hands back a local file, the plugin records its path. Opening a preview reads that file on the Mac that ran the task and serves it through the profile’s dashboard.

On the first Reminders access setup, the plugin compiles its Swift helper with the Xcode Command Line Tools, creates a per-user signing identity in the login keychain if needed, and signs the helper. macOS asks for Reminders access. Optional cross-device setup can use Tailscale Serve to provide a private dashboard address.

Board settings and task history live in your local Hermes profile. When you delegate a reminder, the plugin adds a line to its notes identifying the Mac working on it. If you've set up task links, that line also opens the card in Hermes.

This is a macOS preview. Setup on a brand-new macOS account and iPhone-to-Mac iCloud sync still need verification. For local signing, permission recovery, and optional private task links on another device, see the [installation guide](docs/installation.md).

[Source on GitHub][repository] · [Build and test](docs/development.md) · [MIT license](LICENSE) · [Third-party notices](THIRD_PARTY_NOTICES.md)

[repository]: https://github.com/nicolasdmolina/hermes-reminders-kanban-plugin
[demo-video-url]: https://github.com/user-attachments/assets/72257989-64f8-47c0-b5c2-9c2fb4390efd
[hero-image]: docs/media/board.png
