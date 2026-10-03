# homebridge-myhonda — standing rules

Homebridge plugin for a Honda e (UK, My Honda+ API). Homebridge v2.3.1 on a Raspberry Pi, Node 24.
Branch: `claude/homebridge-honda-plugin-in08vm`.

The owner is a complete novice: explain things plainly and give exact, step-by-step instructions.

## Standing rules

1. **Protected files.** Do NOT modify `src/api/auth.ts`, `crypto.ts`, `httpClient.ts`, `diagnostics.ts`, `client.ts` or `config.schema.json` unless it is proven absolutely necessary and the owner has agreed. Changes to `src/platform.ts` need a stated justification. The Honda API is unofficial and undocumented. Never log passwords, tokens or keys.

2. **Versioning.** Every code change must bump the version in `package.json` (semver, e.g. 1.0.1 -> 1.0.2) and must never reuse a version for a different commit. Add a short `CHANGELOG.md` entry. Startup must log `My Honda vX.Y.Z initialising... (commit <sha>)`. Before reporting a build ready, check the built version matches `package.json`.

3. **Build reports.** Every build report must end with:
   - `Version: X.Y.Z`
   - `Commit: <sha>`
   - The Raspberry Pi install command:
     `npm install github:tm6rbzpww8-cmyk/homebridge-myhonda#claude/homebridge-honda-plugin-in08vm`

4. **Safety.** A status poll must NEVER trigger a vehicle command. One HomeKit tap = exactly one Honda command. All writable controls (Doors lock, Climate, Charging, Find My Car/horn) must keep going through `RemoteCommandGuard` (`src/accessories/remoteCommandGuard.ts`): it de-duplicates in-flight writes, short-circuits identical retries after a failure/timeout, and trusts a confirmed command over stale polls for 2 minutes. Never weaken this.

5. **Process.** Reproduce a bug before fixing it. Add regression tests that FAIL on the buggy code and PASS after the fix. Before any commit run the full test suite (`npm test`), lint (`npm run lint`) and build (`npm run build`). Do not push until all pass. Do not make unrelated changes. Do not create pull requests unless asked.

6. **Git hygiene.** Stage specific files by name (never `git add -A`). Never commit `src/buildInfo.ts` (`npm run build` regenerates it with the real commit; the committed version is the 'unknown' placeholder), `package-lock.json` changes the owner didn't ask for, or `.DS_Store`. Commit messages end with:
   `Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>`

7. **Destructive actions.** Ask before anything destructive or hard to undo (force-push, `reset --hard`, deleting branches).

## Current state

v1.0.1, commit 34ee0a1.

- Still to verify on the real car: Climate sends ONE command per tap (no repeats).
- The Find My Car switch is missing only because Honda doesn't report that capability for this car.
- Raw battery fields beyond `soc`, `evRange`, `evClimateOffRange`, `chargeStatus` and `plugStatus` (e.g. `chargeMode`) are not fully mapped yet.
