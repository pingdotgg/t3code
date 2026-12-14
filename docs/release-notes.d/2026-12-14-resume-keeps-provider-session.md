## 2026-12-14 — Long resumes no longer fail the turn

- On a busy machine, reloading a long chat's history could take longer than the idle timeout. CodeShip then closed the provider session, and the turn failed with "The provider could not start this turn." CodeShip now keeps the session open until the reload finishes.
