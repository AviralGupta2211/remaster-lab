# Remaster Lab — agent instructions

## Parallel sessions: git workflow

Several agent sessions work on this repo at once, from different terminals, all as the
same GitHub user. `main` is protected by a ruleset: direct pushes are rejected; changes
land only through a PR whose CI (`test`, `secret-scan`) is green. Merging `main`
auto-deploys the public site, so never merge anything you haven't tested.

1. **Never commit on `main`, and never edit files in a directory another session may be
   using.** Before changing anything, make your own worktree and branch:
   `git fetch origin && git worktree add ../remaster-lab-wt/<branch> -b <branch> origin/main`
   (or use your built-in worktree isolation). Do all work there.
2. **Before pushing**, both must pass locally: `node tests/run.js` and `python3 web/build.py`.
3. **Land it**: `git push -u origin <branch>`, then `gh pr create --fill`, then
   `gh pr merge --auto --squash`. GitHub merges it by itself when CI passes, deletes the
   branch, and deploys. Don't wait around for the merge unless the change is urgent;
   check `gh pr checks` later if you need to confirm.
4. **If the PR conflicts**: `git fetch origin && git rebase origin/main && git push --force-with-lease`.
5. **Afterwards**: `git worktree remove ../remaster-lab-wt/<branch>` (from the main checkout).
6. **Emergency direct push** (owner's call only, never an agent's own initiative):
   disable the ruleset, push, re-enable —
   `gh api -X PUT repos/AviralGupta2211/remaster-lab/rulesets/29374426 -F enforcement=disabled`
   then the same with `-F enforcement=active`.

## Spotify Web API work

This app's Spotify integration (`web/src/spotify.js`) runs on a **Personal-tier** Spotify app:
browser-only Authorization Code + PKCE, single scope `user-top-read`, no client secret anywhere.
When building on the Spotify Web API, follow Spotify's own agent guidelines below
(from https://developer.spotify.com/personal/documentation/web-api/tutorials/building-with-ai — verbatim):

```
When building with the Spotify Web API on a Personal app:
- Use the app's confirmed tier. If the tier is unknown, start with Personal.
  If the tier affects what you can build, ask the developer to select the app
  and check its Web API tier at https://developer.spotify.com/dashboard.
  A Client ID alone doesn't identify the tier. Find the matching guide and
  spec at https://developer.spotify.com/llms.txt.
- Use the OpenAPI spec as the source of truth for paths, parameters and schemas:
  https://developer.spotify.com/reference/web-api/open-api-schema-personal.yaml
  Use only the endpoints in this spec. Others aren't available to Personal
  apps. Don't guess.
- Personal apps are for personal, non-commercial use. Only the app owner and
  up to 5 users added on the app's User Management page can use the app.
  Anyone else gets a 403, even after signing in successfully.
- Personal apps share request quotas across the developer account and also
  have rate limits. If the developer needs commercial use or a wider audience,
  point them to https://developer.spotify.com/business/apply and keep using
  the app's current tier while the application is pending.
- The app owner needs Spotify Premium, or every request returns 403. Users
  who sign in don't need Premium, except to control playback.
- For user data, use Authorization Code with PKCE, or Authorization Code if
  there's a secure backend. Use Client Credentials only for public data.
- Redirect URIs must use HTTPS, except loopback addresses like
  http://127.0.0.1:PORT/callback. Never use localhost or wildcards. Register
  loopback URIs with a port; with PKCE, any port works if the path matches.
  Tell the user the exact redirect URI to add, and how: open
  https://developer.spotify.com/dashboard, select their app, and add it under
  Redirect URIs in the app's settings.
- Request only the scopes the app needs.
- If the app needs the Client Secret, create a .env file with a placeholder and
  ask the user to add the secret there. Never ask the user to paste the secret
  into the chat, and never expose it client-side.
- Store tokens securely, refresh them, and re-authorize when the refresh fails.
- On a 429, check the reason field in the response body. If it's
  QUOTA_EXCEEDED, stop calling the affected endpoints and don't retry
  automatically. Otherwise, wait for the time in the Retry-After header and
  retry a few times at most. Cache responses to stay within the quota.
- On a 403, tell the user the likely cause: the user isn't on the allowlist,
  the app owner isn't Premium, a scope is missing, or (for playback) the
  user isn't Premium.
- Handle every documented HTTP error and show a clear message to the user.
- Follow the Developer Terms (https://developer.spotify.com/terms): store or
  cache Spotify content only as strictly necessary, and never use it to train
  or feed a machine learning or AI model.
- Attribute Spotify content with the Spotify logo, as described in the Design
  Guidelines (https://developer.spotify.com/documentation/design).
```

### Design constraints for the planned recommendation feature

- Spotify's Recommendations, audio-features, related-artists and browse endpoints are
  deprecated/removed. Recommendations must be computed by Remaster Lab's **own,
  non-ML logic** over the top-items data (`GET /me/top/{type}`, scope `user-top-read`).
- The Developer Terms bar feeding Spotify content to any ML or AI model — do not send
  a user's Spotify data to an LLM or train anything on it.
- `GET /me` no longer returns email, country, product or followers; only rely on
  `display_name` and `id`.
- Spotify content shown in the UI needs Spotify-logo attribution per the
  [Design Guidelines](https://developer.spotify.com/documentation/design).
- A public rollout of Spotify features needs the **Business tier** (registered business,
  verification, integration approval). Until then the panel serves the owner + 5
  allowlisted users.
