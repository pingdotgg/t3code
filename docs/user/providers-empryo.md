# Empryo

Run [Empryo](https://empryo.com) in T3 Code with the models and accounts you already connected to it on your server machine. Requires **Empryo 4.2.2+**.

## Set up and update

1. Install Empryo on the server machine:
   ```bash
   curl -fsSL https://empryo.com/install.sh | bash
   ```
2. Run `empryo`, connect a provider with `/login` or `/keys`, and choose a default model with `/model`.
3. Add **Empryo** in **Settings → Providers** (set **Binary path** if `empryo` isn't on `PATH`).

Update Empryo on the server machine; T3 Code does not update it.

## Models

The model picker lists the models of every provider you connected in Empryo. **Default** uses Empryo's default model for the project folder. Refresh the provider after connecting another one. Reasoning effort follows your Empryo settings.

## Permission modes

| Mode            | Behavior                                                                                 |
| --------------- | ---------------------------------------------------------------------------------------- |
| **Supervised**  | Asks before every edit, command, and other change.                                       |
| **Auto**        | Edits the workspace freely; asks before risky commands and writes outside the workspace. |
| **Full access** | Never asks for permission.                                                               |

**Auto-accept edits** is not supported (falls back to Supervised).

## Limitations

- Steering into a running turn stops that turn and answers the new message in the same session.
- Plan mode and T3 Code text generation (titles, commit messages, PR descriptions, branch names) are not supported. Pick another provider for text generation.
