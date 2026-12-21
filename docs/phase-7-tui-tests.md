# Phase 7: upstream TUI unit-suite inventory

Pinned Pi revision: `0d3807b86c1c1a1f2fd97c91e79192ce8fe3a327`.
Upstream ran 51 files: 1,250 passing cases and 2 skips. Run native counterparts with `bash tests/tui-unit.sh`.
The table records file-level status, not the number of native assertions. “Partial” means native coverage exists for some behavior in the file but has not been matched case by case. “Unmapped” means no native counterpart has been verified for this inventory.

| Upstream file (suffix `.test.ts` omitted) | Native coverage |
|---|---|
| autocomplete-skill-slash | 7/7 — `skill_slash_completion_cases`; interactive slash-name menu exercised by the changelog completion PTY scenario |
| autocomplete | Unmapped |
| bug-regression-isimageline-startswith-bug | 11/11 — `image_line_regressions` |
| colors | Unmapped |
| container | Partial — `container_output_reuse`, `container_child_rendering`, and `box_output_reuse` cover cached rows, child updates, nested custom rendering, and Box background invalidation |
| editor-history-keybindings | 1/1 — `prompt_history_restores_draft` and the configured prompt history scenario in `tests/interactive-pty.py` |
| editor | Partial — editor cases in `tests/tui-editor.rt`, including CSI-u bracketed paste and atomic undo |
| exit-restore | Partial — `verify_exit_restore` in `tests/interactive-pty.py` exercises both exit paths, including termios restoration; native mouse and focus reporting are not enabled or tested yet |
| fuzzy | 20/20 — `fuzzy_cases` |
| input | Partial — `input_layout` and `input_set_value` cover viewport rendering and prefill editing; the styled model selector scenario exercises undo after typing into a prefilled search |
| keybindings | 7/7 — `keybinding_cases`; configurable dispatch is wired for prompt-history actions only |
| keys | Partial — Kitty keypad printable codes in `kitty_keypad_cases`; keypad editing and submission in `tests/interactive-pty.py` |
| latex | Unmapped |
| layout | Partial — `text_and_box_layout` |
| markdown | Partial — `markdown_cases` (including both strikethrough cases and the width-bounded nested blockquote), `markdown_table_cases` (including pipe-free single-column rows and delimiters after an orphan math opener), `markdown_streamed_fences`, `markdown_html_comments` (five upstream comment cases, including blockquotes and lists), `markdown_angle_autolinks`, `markdown_bare_urls`, `markdown_email_autolinks`, and `markdown_show_link_urls`; styled scenarios in `tests/interactive-pty.py` |
| mouse-components | Unmapped |
| native-clipboard-linux | Unmapped in unit suite |
| native-module-path | Unmapped |
| native-platform | Unmapped |
| overlay-non-capturing | Unmapped |
| overlay-options | Partial — six width overflow cases in `overlay_overflow_cases`, fifteen layout cases (including negative margins) in `overlay_geometry_cases`, and stacking coverage in `overlay_renderer_cases`; overlay handles after stop are not mapped |
| overlay-short-content | 1/1 — `overlay_short_content` |
| overlay-terminal-image | Partial — `overlay_image_cases`, `overlay_image_coverage`, `fullscreen_kitty_redraw`; cached fullscreen Kitty placement protocol is not fully mapped |
| program-resume | Partial — `verify_program_resume` in `tests/interactive-pty.py` compares signed reports, child-process token removal, normal quit, and signal shutdown; upstream formatter edge cases are not mapped individually |
| program-status | 5/5 — `program_status_cases`; negotiation and agent lifecycle exercised in `tests/interactive-pty.py` |
| regression-overlay-cjk-boundary | 4/4 — `overlay_line_cases` |
| regression-regional-indicator-width | 5/5 — `regional_indicator_width_cases` |
| regression-sigwinch-kill-eacces | Unmapped |
| regression-slice-by-column-ansi-order | 2/2 — `grapheme_slice_cases` |
| select-list | 6/6 — `select_list_cases` |
| settings-list | 5/5 — `settings_list_cases` |
| slice-graphemes | 4/4 — `grapheme_slice_cases` |
| stdin-buffer | Partial — `bracketed_paste_buffer` covers complete and fragmented paste payloads, newlines, and Unicode; `kitty_printable_echo_cases` covers duplicate Kitty printable input; `interrupted_terminal_color_replies` covers canceled and interrupted OSC color replies. Paste, Kitty echo, and OSC recovery are also exercised in `tests/interactive-pty.py` |
| suspend-signal | Unmapped |
| tab-width | 6/6 — `tab_width_cases`, `grapheme_slice_cases` |
| terminal-colors | 6/6 — `terminal_color_reports`, `terminal_color_queries`; delayed-fragment handling also exercised in `tests/interactive-pty.py`. Color queries are not yet requested by the interactive theme logic. |
| terminal-image | Partial — `terminal_images`, `terminal_image_sizing`, `terminal_capabilities`, `terminal_image_dimensions`, `terminal_image_fallback` |
| terminal | Partial — four timeout tests, Kitty/modifyOtherKeys negotiation and control-safe title formatting in `tests/tui-editor.rt`; configured fragmented input, dimension fallback, program-status and keyboard negotiation, progress clearing, and session title updates in `tests/interactive-pty.py` |
| text | 1/1 — `text_cache_identity` |
| truncate-to-width | 16/16 — `truncate_to_width_cases`, `truncate_visible_width_cases`, `visible_width_cases` |
| truncated-text | 9/9 — `truncated_text_cases` |
| tui-alt-screen | Partial — `verify_fullscreen_exit_output` in `tests/interactive-pty.py` verifies keyboard restoration before leaving the alternate screen and transcript replay on quit; mouse cleanup and the other exit assertions are not mapped |
| tui-cell-size-input | 2/2 — cell-size response and Escape scenarios in `tests/interactive-pty.py`, parsing in `terminal_images` |
| tui-overlay-style-leak | 2/2 — `overlay_italic_does_not_leak` |
| tui-render | Partial — native TUI renderer cases, including `prompt_markers_stay_internal`, `cursor_markers_stay_internal`, `cursor_next_to_overlay` (hardware cursor only), `bounded_inline_writes`, `inline_resize_cases` (including Termux height changes), `shrinking_tui_clears_previous_rows` (including adding content after an empty frame), and `removed_trailing_empty_row` |
| tui-shrink | 1/1 — `shrinking_tui_clears_previous_rows` |
| undo-stack | 2/2 — `undo_stack_cases` |
| visible-width | 8/8 — `visible_width_cases` |
| wheel-scroll | 6/6 — `wheel_scroll_cases`; interactive mouse dispatch not yet wired |
| word-navigation | Partial — `word_navigation_boundaries` |
| wrap-ansi | 25/25 — `ansi_wrapping_cases` |

Audited full-file mappings: **25/51 files, 162/1,252 cases**. Partial matches are not included in this count.

Parked: multiline blockquotes with explicit and lazy continuation. Native unit coverage passed, but pinned Pi dims the trailing blank cells on continuation rows and the native styled PTY differential still failed in both modes. The unmerged patch and second comparison log are in `build/phase7-multiline-quote-parked.patch` and `build/phase7-quote-pty-attempt2.log`.
