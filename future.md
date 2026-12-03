# future

## Purpose

Multi-subscription extension for pi: use several OAuth accounts per provider with automatic rate-limit rotation, ordered fallback chains and project-level account affinity.
This fork carries Joel's failover fixes on top of `hjanuschka/pi-multi-pass` and is what pi loads on all four machines.

## Future goals

- A rate limit or expired login on one account never ends a turn while another account or chain hop can serve it.
- Stay mergeable with upstream releases.
