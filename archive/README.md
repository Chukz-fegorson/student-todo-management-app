# Archived v2 server tests

These tests were written for the `server/` folder that existed in the `v2`
branch as a Git submodule. That submodule was committed without a `.gitmodules`
file, so its source was never published and could not be cloned.

The consolidated StudyFlow backend in this project is the recovered monolithic
server (`server/index.js`, `server/commerceFeed.js`, `server/parentRoutes.js`).
Its endpoint contracts match the active frontend, but its internal file layout
does not match the modular `server/domains/...` paths imported by these tests.

They are kept here as executable specifications for a future refactor of the
backend into domain modules. They are intentionally excluded from `npm test`.
