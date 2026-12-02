# Design canvas

Use the design canvas to explore layouts and compare variations in a thread. Try asking your agent, "Make three onboarding designs on the canvas and show me the welcome frame in this thread."

The canvas lives in `design.canvas/` at the root of the thread's working folder. Each HTML file directly inside it is one frame. Keep each frame self-contained by embedding its styles, scripts, and local assets. Commit the folder with your project to keep the designs in version history.

The canvas panel shows the current files as you or your agent edit them. When your agent shows a frame in the thread, T3 Code saves a copy at that point in time. Later edits appear in the panel while the copy in the thread stays as it was.
