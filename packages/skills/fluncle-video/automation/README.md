# Render one queued finding

Automatic video rendering is paused pending a local benchmark. The queue, [video skill](../SKILL.md) and [single-finding prompt](render-queue.prompt.md) remain available for an operator-approved manual run.

Read the queue with `fluncle admin tracks queue --limit 1 --json`. A run with an assigned `FLUNCLE_RENDER_LOG_ID` checks that exact finding first. Otherwise take the oldest waiting finding. Stop if the queue is empty or the assigned video has already shipped.

Run only one render at a time. Review the bundle before approving an upload. Shipping sets `video_url`. The [publish timer](../../../../docs/agents/hermes/publish-advance-timer/README.md) has its own switch and can act on eligible videos independently.
