# Native Pi model parity

Use the following comparison order when the user refers to an item by number. The reference is a model called through a native Pi provider, regardless of where inference runs.

1. Thinking levels
2. Images and attachments
3. Context window and output limits
4. Generation parameters
5. Sessions and conversation history
6. Available tools
7. Workspace files and permissions
8. Streaming and steering
9. Usage and cost
10. Authentication, latency, and offline behavior

For item 2, compare the content Pi actually passes to a chat provider. Pi 1.9 user messages and tool results carry text and images. The CLI includes text file contents in the prompt and passes supported image files as image blocks. A vision-capable peer should receive those image blocks, including images from history, steering, and tool results. ACP also supports audio and embedded resources, but Pi 1.9 chat has no corresponding native attachment block.

For item 3, compare the selected agent's active context window and largest selectable output budget. A budget selected for one request can be smaller than the catalog maximum. Local testing with agy 1.5.28 and `gemini-4-hydrogen` returned a 1,048,576-token context window through ACP. Its ACP session and CLI model catalog omitted the output ceiling, which Pi 1.9 lists as `0` when registered as unknown.

For item 4, use Pi sampling overrides and explicit request parameters for controls exposed by the selected ACP agent. Session mode is a separate ACP selector. Local agy 1.5.28 advertised `default`, `accept-edits`, `auto`, and `plan` for Hydrogen. The agent controlled sampling and output length internally.

For item 5, Pi owns the conversation. Continue a live ACP session only when the prior messages match the Pi transcript. A saved fork source is immutable and can be shared by independent resumptions. When local history diverges, rebuild from the visible Pi branch, including tool results and supported images. ACP prompt input carries user content blocks and does not expose an API for importing arbitrary assistant and tool turns.

For item 6, Pi's current tool declarations govern workspace calls, including extension tools and tools loaded during a turn. agy prefixes MCP function names with `mcp_pi_workspace_`, leaving 47 characters for a tool name. The bridge assigns a short alias when needed and routes the call to Pi by its original name. agy 1.5.29 retains its initial tool declarations, so a change after a tool result requires a fresh ACP session. Other ACP agents receive MCP tool-list change notifications. On Hydrogen, the restricted agy profile still exposed its internal `manage_task` even with default components excluded.

For item 7, Pi resolves file paths and runs commands in the active Pi workspace. Absolute paths refer to the Pi client. The same local tool hooks decide whether to allow, confirm, or block each call. Restoring a saved Pi session uses its workspace directory when matching the ACP checkpoint, even when Pi starts in another directory.

For item 8, text and thinking follow ACP chunk boundaries. Plans and tool previews are transient Pi UI updates. Only the MCP request supplies executable tool arguments. Local agy 1.5.29 reported complete input objects in its ACP tool updates. Pi consumes queued steering after tool execution, before the next model step. Agents advertising `_meta.steering.supported` can acknowledge `_session/steering` while the tool is paused. With Hydrogen, sending a concurrent ACP prompt could cancel the outstanding read or allow the old plan to request another file. Continuing from Pi's transcript at that boundary preserves the completed result and the order of user instructions.

For item 9, Pi records the final prompt's token counters and applies the selected model's pricing. A tool-using prompt can span multiple model steps, so its total can exceed the live context occupancy reported by ACP. Pi 1.9 uses the assistant message's total for its context estimate. The raw usage updates expose the agent's occupancy independently. ACP cost updates carry a cumulative session balance. Only a USD difference with a known opening balance and a reported closing balance can override Pi's estimate. A fork needs its own opening balance to distinguish inherited charges from new work.

For item 10, model listing reads the saved catalog locally. In the TUI, selecting a remote model can overlap SSH startup and ACP initialization with editing the first prompt. The agent receives the tools and system instructions only when the ACP session opens. A compatible follow-up reuses the live session. Pi's provider login selects a peer and relays the Google authorization flow to its agy process. Credentials and quota belong to the account on that peer. Inference requires connectivity to both the peer and its model service.
