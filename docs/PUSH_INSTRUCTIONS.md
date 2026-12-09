# Pushing StudyFlow v3

## Status

✅ **Branch `v3` has been pushed to GitHub.**

- Local project: `C:\Users\chuks.omedo\Documents\Default Project\StudyFlow`
- Branch: `v3`
- Commit: `f115384` - `feat: one-click start/stop launchers and local resource sheet`
- Remote: `https://github.com/Chukz-fegorson/student-todo-management-app.git`
- GitHub branch: `https://github.com/Chukz-fegorson/student-todo-management-app/tree/v3`

`server/.env` and all local tool/database folders are git-ignored, so no secrets
or binaries are in the commit.

## What made the push work from this network

This PC uses a corporate proxy. Git's OpenSSL backend needs the proxy as an
environment variable; it does **not** read the IE proxy settings automatically.

The working command was:

```powershell
$env:http_proxy="http://trendgate.interswitchng.com:8080"
$env:https_proxy="http://trendgate.interswitchng.com:8080"
cd "C:\Users\chuks.omedo\Documents\Default Project\StudyFlow"
git push -u origin v3
```

Git is configured with:

- `http.sslBackend=openssl`
- `credential.helper=manager` (Git Credential Manager)

## Future pushes from this network

Set the proxy variables first, then push:

```powershell
$env:http_proxy="http://trendgate.interswitchng.com:8080"
$env:https_proxy="http://trendgate.interswitchng.com:8080"
cd "C:\Users\chuks.omedo\Documents\Default Project\StudyFlow"
git push
```

If Git Credential Manager asks you to sign in, approve the browser window.

## Future pushes from a network without a proxy

From most home/mobile networks you can simply run:

```powershell
cd "C:\Users\chuks.omedo\Documents\Default Project\StudyFlow"
git push
```

If authentication fails, create a fine-grained GitHub token with
`Contents: Read and write` for this repository and use it as the password when
Git prompts.

## Push from another machine using the bundle

A self-contained Git bundle was created next to the project:

```text
C:\Users\chuks.omedo\Documents\Default Project\StudyFlow-v3.bundle
```

On the other machine:

```powershell
git clone StudyFlow-v3.bundle StudyFlow
cd StudyFlow
git remote set-url origin https://github.com/Chukz-fegorson/student-todo-management-app.git
git push -u origin v3
```

## Verify the branch on GitHub

```powershell
git ls-remote --heads origin v3
```

Expected output:

```text
f115384abfff3566df5a74abc918c2757225f8de	refs/heads/v3
```

Then open:

```text
https://github.com/Chukz-fegorson/student-todo-management-app/tree/v3
```

The branch should contain 112 tracked files including
`docs/CONSOLIDATION_PLAN.md` and `docs/LOCAL_RESOURCES.md`.

## Running the app locally

```powershell
cd "C:\Users\chuks.omedo\Documents\Default Project\StudyFlow"
npm run dev
```

Or double-click the `StudyFlow` shortcut on the Desktop.

`npm run dev` starts the local PostgreSQL cluster if it is stopped, starts the
backend on port 4000, waits for `/health`, then starts Vite on port 5173.
