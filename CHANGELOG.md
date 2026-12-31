# Changelog

## 0.4.0 (unreleased)

- Render single-asterisk thoughts like parenthetical asides while preserving saved replies, code and literal text.
- Add brief and full manual openings, diary and instant starters, and labeled local suggestions for unavailable starter replies.
- Send reference pictures on the first turn or on demand. Show response outcomes and context composition.
- Improve everyday memory extraction and deduplication. Skip refusals and support opting out per turn.
- Start with the sidebar collapsed and add a New Chat shortcut next to Temporary Chat.
- Show edited input immediately, keep the draft if regeneration fails and update automatic titles when switching versions.
- Add optional system notifications for successful replies without exposing conversation text or titles.
- Add independent chat imports and separate controls for local and global world books.
- Sync independent spaces, character overrides and compatible diary summaries with paired clients. Preserve conflicts.

## 0.3.0 — 2026-12-16

- Limit the starter to new chats and support empty sends for continuation, including Gemini-compatible endpoints.
- Add shared user profiles, per-character reference images, persistent presets and paired LAN sync for these settings and chat history.
- Bundle Tavern card, preset, history and world book support with the desktop app.
- Add editable messages, alternate replies, recovery, temporary conversations, scene chat and work progress.
- Summarize diaries in batches of 20, with separate usage accounting and manual catch-up.
- Refresh the interface, reading styles, portable archive, and browser regression coverage.

## 0.2.0 — 2026-10-18

- Introduce Perch, a standalone desktop AI companion and workspace.
- Add “先让模型说话” beside Send, retaining drafts and pending images.
- Reorder new session prompts so fixed rules, persona and environment precede changing references.
- Keep the fixed prefix stable when switching from conversation to diary generation.
- Explain first-turn cache behavior without changing actual reported usage.
- Preserve existing session snapshots and history.
- Add Chinese/English documentation, an isolated demo, release-file checks, browser tests and Windows/Linux CI.
- Build a Windows launcher and portable archive from published source.
