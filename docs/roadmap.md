# Roadmap

What has shipped, what is next, and what is waiting on a decision. Kept next to the code, so nothing asked for gets lost between releases.

## Next

- **Memory of the main window with many sessions.** It reached 899 MB with 11 sessions. Read a snapshot from Help → Save Memory Snapshot and fix what holds it.
- **Three Code Reviewer tests that fail on Node 22** (`review-engine-moves`: updating a branch in a copy). They also fail on 0.8.85, before these changes.
- **Commit view across a project's repositories.** IntelliJ's Commit view groups changes by repository and commits to all of them with one message. The branch widget already updates, fetches and pushes them together; committing is the missing part.

## Waiting on a decision

- **PR #78, the organization server.** It was reviewed and left out of the releases. Fixing it in its own branch means addressing these first:
  - an account takeover through a multi-tenant Microsoft sign-in;
  - relay websockets that survive sign-out;
  - private folders that are checked only when they are opened;
  - a server-supplied regex that runs in the main process;
  - a rate limit that `X-Forwarded-For` bypasses;
  - its overlap with develop's RemoteServer.

## On the branch, not yet released

- **One MCP server per session.** The six servers the app started for every session are now one: `smart-terminal`. The sessions' own tools keep their names; the Code Reviewer bus becomes `review_*`, Jenkins `jenkins_*`, pull requests `forge_*`, Timelogbook `tlb_*` and Kubrik OS `kos_*`. That saves about 200 MB per session.
- **Hidden panels let go.** An extension's panel that has been out of sight for 5 minutes (configurable in Settings → Resources) is released, and drawn again where it was when it is shown. Databases is always kept.
- **Help → Save Memory Snapshot.** Saves a heap snapshot of the window and the memory and CPU of every process, without restarting.
- **Code Reviewer:**
  - merged pull requests no longer read as Declined;
  - "Running now" is a fixed-height strip;
  - a fix's prompt can be scrolled while the fix runs.
- **Docker:** asks less often. **JavaScript:** a starting app shows its phase.

- **Title bar: choose what it shows.** Week, Sessions, Memory, Swap, Disk, Load, Today, the CPU graph, CPU and RAM can each be turned off, in Settings → Look or by right-clicking the title bar.

## Shipped

### 0.8.87

- **Services: Kubernetes.**
  - Every kubeconfig context, with its namespace, and the current one marked.
  - Under each context: Workloads, Network, Configuration, Storage, Cluster and Events.
  - A kind opens that cluster's Kubernetes tab at that kind.
- **Services: Docker.**
  - Compose projects with their health, and Up, Stop, Start, Restart, Pull and Down.
  - Dev Containers, and containers with Testcontainers marked.
  - For each container: its log and details, start, stop, restart, pause, a shell, its port, and remove.
  - Images, networks and volumes, with what is unused marked and a way to clean it up.
- **Services: plain Java applications.**
  - A module that is not Spring Boot but has a class with a `main` is listed under *Application*.
  - It runs the way IntelliJ runs one: compile, then `java` with the classpath.
  - The main class, JDK, VM options, arguments, environment and debugger are set in its configuration.
- **JavaScript window, separate from Spring Boot.**
  - Lists Angular applications (`ng serve`), npm scripts that start something, and Node or TypeScript entry files.
  - Each runs with the folder's package manager.
  - The console reads the port and the compile state.
  - Each application has its own configuration.

### 0.8.86
- **Project git:** a branch widget for every repository the build names. Update, Fetch, Push and New Branch run across all of them, and branches they share can be checked out together.
- **Database:** a tool window in each folder's stripe, and a new home page for the Databases extension.
- **Git panel:** the panel scrolls as one, so merge and conflict buttons stay reachable, and `Rebasing (n/m)` progress is removed from errors.
- **Settings → Files → Project tree:** text size, density, icon size, colours, modules in bold, details, and each module's folder.
- **Code Reviewer:**
  - pull requests are listed by number;
  - a suggested merge order, from dependencies nobody declared;
  - Update and Rebase from the target are always available.

### 0.8.85
- **Build marks:** a spinner, a green tick or a red cross on the module, on the Build button and on its tab.
- **Spring configuration icons:** `application*.yml` and `application*.properties` files get the Spring leaf.
- **IntelliJ Dark:** a new look, which is now the default dark theme.

### 0.8.84
- **Build window:** a Build window like IntelliJ's.
- **One build at a time per project.**
- **Spring Boot's log:** shown in columns.

### 0.8.83
- **Tools in the dock:** the folder's terminal and Git open as dock tabs, and any tool can move out and back in.
- **Diff tab:** IntelliJ's diff opens as an editor tab, with partial commits.
- **Folding:** XML, TypeScript and Java fold.
- **Gutter:** IntelliJ's line-number behaviour.
- **Spring Boot Run Dashboard:** a tree with a context menu.
- **Code Reviewer:**
  - a terminal and an Ask Claude for each pull request;
  - whether each one is merged or rebased with develop.
