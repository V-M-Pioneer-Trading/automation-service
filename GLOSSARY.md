# Automation glossary

The autopilot's own terms. Workspace-wide terms are in `../meta/GLOSSARY.md`.

- **Refuel point** — a waypoint whose market sells FUEL (meta#394). Only there does a ship top up, and only there may a
  route count a stop.
  _Avoid_: fuel station (the game's waypoint type and the `MARKETPLACE` trait do not say FUEL is sold).
- **Dock time** — the task time of a scout or contract task minus its flight (meta#132): measured, else the knob
  `cycle.transactOverheadHoursPrior`.
  _Avoid_: overhead (the mining cycle's figure), dwell time (only the code says `dwell`).
