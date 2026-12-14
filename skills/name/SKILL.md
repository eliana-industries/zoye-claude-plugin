---
name: name
description: Name this Claude Code session for Zoye ("pricing", "website"), so the user can send work to it by that name from Zoye. Use when the user runs /zoye:name.
user-invocable: true
allowed-tools:
  - mcp__plugin_zoye_zoye__name
---

# /zoye:name

Arguments: $ARGUMENTS

This names one SESSION. If the user wants to name their assistant itself, for teammates to use ("call yourself Pip"), that is the zoye assistant_name tool, not this one.

Call the zoye name tool with the arguments as the name, then tell the user in one line what Zoye now calls this session, and pass on any advice in the result.
