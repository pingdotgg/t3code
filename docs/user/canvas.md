# Design canvas

Use the design canvas to explore layouts and compare variations in a thread. Try asking your agent, "Make three onboarding designs on the canvas and show me the welcome frame in this thread."

The canvas lives in `design.canvas/` at the root of the thread's working folder. Each HTML file directly inside it is one frame. Keep each frame self-contained by embedding its styles, scripts, and local assets. Commit the folder with your project to keep the designs in version history.

The canvas panel updates when your agent finishes an edit. If you change a frame outside T3 Code, choose **Refresh** in the panel to see it. When your agent shows a frame in the thread, T3 Code saves a copy at that point in time. Later edits appear in the panel while the copy in the thread stays as it was.

Your agent's canvas tools need a thread with full access. In a supervised thread the agent reads the frame files itself and shows them as HTML renders.
