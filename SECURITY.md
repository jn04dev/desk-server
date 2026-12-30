# Security Policy

## Reporting a Vulnerability

Please report security vulnerabilities privately through GitHub Security Advisories for `jn04dev/desk-server`:

https://github.com/jn04dev/desk-server/security/advisories/new

Do not open public GitHub issues for undisclosed security vulnerabilities. Include reproduction steps, affected endpoints or adapters, and any relevant logs with secrets removed.

## Security Model

Desk Server is designed as a single-owner local daemon paired with private Tailscale access:

1. **Loopback binding and Tailscale Serve**: The local admin plane binds strictly to `127.0.0.1` (default port `8765`). Remote access runs on a separate loopback listener (default port `8766`) intended to sit behind `tailscale serve` HTTPS with verified `Tailscale-User-Login` headers and strict `Host` and `Origin` checks.
2. **Paired device authentication**: Remote API and WebSocket clients authenticate with device-scoped Bearer tokens issued via short-lived one-time pairing codes created on the local host admin page. Paired device records are stored locally with restricted file permissions (`0600`).
3. **Fail-closed sealed-path privacy denylist**: Sensitive paths (such as `.ssh`, `.gnupg`, `.aws`, `.kube`, `.docker`, `.netrc`, `Keychains`, `.env*`, any dot-folder with `m365` in its name, private key files, and `health`, `tax`, `taxes`, `compensation`, `payroll`, `personal-finance` directories, numbered ones such as `05 Health` included) are classified `local: true` after canonical realpath resolution and symlink checks. Sealed records and credential patterns are scrubbed before leaving the host.
4. **Live Voice speaker verification gate**: Optional local ONNX CAM++ speaker verification gates voice commands and terminal dispatch so background voices cannot trigger agent actions.
5. **Agent history**: The optional memory index redacts credentials and leaves out sessions that ran in, or opened files in, sealed folders. Its cold archive is a plain Zstd copy of each transcript (mode `0600`), so it holds whatever the transcript held; put it on an encrypted volume. Remote callers need a paired, unlocked device and cannot choose the archive folder. Desk never writes to or deletes an agent tool's own files. See [docs/MEMORY.md](docs/MEMORY.md).
6. **Remote shell**: A paired device can open plain shell Spaces and type into plain shells, so a stolen device token gives a shell as the owner's user. The folder and privacy rules decide where a shell starts, not where it can go. Set `requireBiometricForRemoteShell` to ask for a Secure Enclave proof first; a remote device cannot turn that off without one. The Space that runs Desk Server never takes remote input. See [docs/BACKEND.md](docs/BACKEND.md#plain-shell-spaces).
7. **Scoped external writes**: Linear staging mutations are restricted strictly to the configured personal team key; all shared teams remain read-only.
