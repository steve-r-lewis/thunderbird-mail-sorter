# Auto Hierarchical Sorter v3.1.0

## Hardening & Performance Enhancements in v3.1.0
1. **Chunked POP3/IMAP Move Execution (`moveMessagesInChunks`):** Splits large batch moves across Sorting, Unsorting, Merging, and Undo into configurable chunks (default: 250 messages per step) with live toolbar status updates and event-loop yields so Thunderbird remains responsive on multi-thousand-message `mbox` folders.
2. **Hardened Subject Topic Extraction:** Strips `Re:`/`Fwd:` chains, bracketed tags, URLs, invoice/order reference codes (`INV-`, `ORD-`, `#1234`), currency values, ordinal dates (`1st`, `24th`), hex hashes, and duplicate-word phrases (`Steve Steve`) so subject subfolders stay clean and meaningful.
3. **Hardened Relay & Local-Part Filtering:** Rejects machine-generated hex/UUID local-parts and ignores generic relay platform display names (`Zoom`, `Zoho Calendar`, `Eventbrite`, `Patreon`, `Substack`) during identity resolution.
