# System
This section is not sent: the call keeps the overseer's own system prompt.

# Prompt
Your journal has grown too long and must be summarized. It is below as data.

{{journal}}

Write a summary of at most {{half}} characters (never more than {{limit}}). Keep the recurring themes, the open questions, the systemic suggestions and the most recent incidents; drop one-off details of old, resolved incidents. Keep it as a Markdown list, one `- ` line per point. Answer with `summary` only. If you cannot, call `abort` with the reason.
