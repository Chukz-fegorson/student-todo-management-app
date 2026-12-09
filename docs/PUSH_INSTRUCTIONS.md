# Pushing StudyFlow v3

## Current state

- Local project: `C:\Users\chuks.omedo\Documents\Default Project\StudyFlow`
- Branch: `v3`
- Commit: `9bbaf47` - `v3: consolidate StudyFlow frontend, backend, database and docs`
- Remote: `https://github.com/Chukz-fegorson/student-todo-management-app.git`
- Status: committed locally, **not pushed**

The push was blocked on the corporate network by Windows schannel certificate
revocation checks (`CRYPT_E_REVOCATION_OFFLINE`). Git has been switched to the
OpenSSL backend locally, which can reach GitHub from this machine, but the
credential sign-in still requires network access that permits GitHub OAuth.

`server/.env` and all local tool/database folders are git-ignored, so no secrets
or binaries are in the commit.

## Push from outside this network

Open PowerShell and run:

```powershell
cd "C:\Users\chuks.omedo\Documents\Default Project\StudyFlow"
C:\Users\chuks.omedo\AppData\Local\Programs\Git-StudyFlow\cmd\git.exe push -u origin v3
```

Git is already configured with:

- `http.sslBackend=openssl`
- `credential.helper=manager`

Git Credential Manager will open a browser window. Sign in as
`Chukz-fegorson` and approve access. When it finishes, the branch is available
at:

```text
https://github.com/Chukz-fegorson/student-todo-management-app/tree/v3
```

If the browser flow is unavailable, create a fine-grained token with
`Contents: Read and write` for this repository and use it as the password when
Git prompts:

```powershell
git push https://<TOKEN>@github.com/Chukz-fegorson/student-todo-management-app.git v3
```

Do not save the token in the remote URL permanently.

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

## Verify after pushing

```powershell
git ls-remote --heads origin v3
```

Expected: a line ending in `refs/heads/v3`.

Then confirm the GitHub branch page shows 112 tracked files and the
`docs/CONSOLIDATION_PLAN.md` file.

## Running the app locally

```powershell
cd "C:\Users\chuks.omedo\Documents\Default Project\StudyFlow"
npm run dev
```

`npm run dev` starts the local PostgreSQL cluster if it is stopped, starts the
backend on port 4000, waits for `/health`, then starts Vite on port 5173.
