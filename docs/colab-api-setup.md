# Colab API setup (MOSS on an app-owned T4)

Status: **implemented, not yet verified on a live Google account**. Automated tests use mock servers and jsdom only. The real sign-in, T4 allocation, kernel, MOSS download, generation and deletion paths have not been run. Do not treat this page as evidence that the provider works against Google.

## What this provider is

**Colab API (MOSS, app-owned T4)** is a separate image provider with the id `colab`. It uses Google's official Colab API to request a standard T4 runtime that the app creates and records as its own, runs the MOSS-Image worker on that runtime, and retrieves the generated PNG.

- Text-to-image only, with the SFT or Base variant.
- No LoRA selection and no image edit in this release.
- The manual MOSS notebook workflow, the manual JANKU workflow and the separate HF Spaces MOSS provider are unchanged and remain available.
- A fresh install keeps the existing default provider and model. No existing user is migrated.

## Before you start

You need:

1. A Google Cloud project with the Colab API enabled.
2. An OAuth client of type **Desktop app** in that project.
3. The downloaded OAuth client JSON file kept somewhere local and private.

The app reads the client ID and an optional quota project value, if present, from that file. It never stores the client secret. A desktop client ID is public-client configuration, not a security boundary. Do not commit, bundle or share the JSON file.

A consent screen in "Testing" state may limit sign-ins to test users and may ask you to sign in again periodically. Google's rules apply, and the current limit has not been verified for this app.

## Setup steps

1. In Google Cloud, use a project where the Colab API is enabled, then create an OAuth client of type **Desktop app**.
2. In the app, open **Settings**, then **Google account**, and pick the client configuration JSON file.
3. Choose **Connect Google** and sign in in the browser window that opens.
4. In **Create**, select the **Colab API (MOSS, app-owned T4)** provider, choose **SFT** or **Base**, then choose **Start**.
5. When the runtime state is **Ready**, choose **Generate**.
6. Use **Stop** to delete the app-owned runtime when you are finished.

## What happens when you press Start

- The app requests a standard T4, never a high-memory runtime.
- One request ID and one runtime ID are used for that logical Start and reused verbatim on retries.
- The app shows a provisional 10-minute allocation window, measured separately from download and model loading. At 10 minutes the app reports that startup has not completed. It does not claim that T4 is unavailable.
- Model setup and the first model load can take much longer than 10 minutes. The UI shows real elapsed time and the real download byte counters. It never shows a percentage or an estimate.
- Model downloads live only on the runtime's own disk. They are lost when the runtime is deleted or recycled, so a new runtime is a cold start. No cache persistence across runtimes is claimed.

## Ownership and stopping

- The app controls only a runtime recorded in its own local, non-secret ownership journal. It does not list the account's runtimes and never stops, attaches to or deletes a runtime you created yourself.
- If a manual Colab session prevents another allocation, the app shows a safe reason mapped from Google's response when one is supplied, otherwise a generic refusal message, and asks you to decide what to do.
- **Stop** asks for confirmation, deletes the app-owned runtime, and reports **stopped** only after a follow-up status check confirms it is gone.
- If the result is unclear, the app reports a cleanup-pending recovery state with the runtime ID. Check Colab and use Stop again.
- Closing the app while it owns a runtime asks whether to stop it. You can cancel the close, close and leave it running, or stop and close.

## Google sign-in and credentials

- The system browser opens for sign-in. The app uses the authorization-code flow with PKCE, a random state value and a temporary loopback listener.
- The requested permissions are **manage your Colab runtimes** (`https://www.googleapis.com/auth/colaboratory`) and **see your account email address** (`https://www.googleapis.com/auth/userinfo.email`).
- The refresh credential is stored only in Windows Credential Manager, under a separate entry for this app. It is never written to a file and never uses the app's legacy plaintext provider-token fallback.
- Access tokens and Colab runtime proxy tokens stay in the Rust backend. They are not written to `localStorage`, snapshots, portable packages or logs.
- **Reconnect** appears when a Colab request reports that the sign-in expired or was revoked, or when the account is disconnected.
- **Disconnect** removes only this app's stored sign-in. It does not revoke the Google project's tokens and does not affect the Colab CLI or other apps.

## Troubleshooting

- **Not signed in.** Pick the client configuration file, then choose Connect Google.
- **Sign-in was rejected or cancelled.** Check that the client is a Desktop app client in a project with the Colab API enabled, then try Connect Google again. If the sign-in has expired, use Reconnect.
- **Waiting after 10 minutes.** The 10-minute window is provisional. Keep waiting or use Stop. Startup has not been confirmed, not disproved.
- **Usage quota used up, no capacity, or too many active runtimes.** Read the message, close any manual Colab runtime you no longer need, and try again later.
- **Cleanup pending.** The runtime ID is shown. Check Colab for that runtime and use Stop to retry the deletion.
- **The runtime did not answer after it was created.** Stop it, then start again.

## Verification status

Verified at the time of writing: **automated tests only** (unit tests with mock servers and jsdom).

Not verified:

- Real Google sign-in and token refresh.
- Real T4 allocation.
- Kernel command execution on a real runtime.
- MOSS download and loading on a real runtime.
- Image generation and retrieval.
- Runtime deletion.
- The close prompt with a live runtime.
- DPI scaling and operation on another machine.

Gate results, when recorded, are in the release verification section of [docs/ui-redesign-plan.md](ui-redesign-plan.md). No portable build is claimed for this provider.

## Related documents

- [Architecture](moss-colab-desktop-architecture.md)
- [Implementation plan](moss-colab-desktop-implementation-plan.md)
- [Project README](../README.md)
