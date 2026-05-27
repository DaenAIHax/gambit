// Save-to-repertoire modal — shared between Explore (current line) and
// Review (a game's mainline). Callers pass a `cards` array shaped like
// the POST /api/repertoires/{id}/cards/bulk payload:
//
//     [{ fen, expected_move_uci, note? }, …]
//
// The dialog handles target picking (existing rep or create-new), POSTs
// the bulk, and reports created/skipped via `onDone`. Keeps the caller
// dumb about repertoire schema specifics so the same UI works from any
// line-producing view.

import { h, Fragment } from "preact";
import { useCallback, useEffect, useState } from "preact/hooks";


async function apiGet(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
    return r.json();
}

async function apiPost(url, body) {
    const r = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
    if (!r.ok) throw new Error(`${r.status} ${await r.text()}`);
    return r.json();
}


export function SaveToRepertoireDialog({
    cards,           // array of { fen, expected_move_uci, note? }
    title,           // dialog title — caller decides ("Save line" vs "Save game")
    onClose,         // () => void
    onDone,          // ({ created: int, skipped: int, rep }) => void
}) {
    const [reps, setReps] = useState([]);
    const [loading, setLoading] = useState(true);
    const [loadErr, setLoadErr] = useState(null);
    const [mode, setMode] = useState("existing");  // 'existing' | 'new'
    const [pickedRepId, setPickedRepId] = useState("");
    const [newName, setNewName] = useState("");
    const [newColor, setNewColor] = useState("w");
    const [submitting, setSubmitting] = useState(false);
    const [submitErr, setSubmitErr] = useState(null);

    useEffect(() => {
        let alive = true;
        (async () => {
            try {
                const list = await apiGet("/api/repertoires");
                if (!alive) return;
                setReps(list);
                if (list.length > 0) {
                    setPickedRepId(list[0].id);
                } else {
                    // No reps yet → default to create-new so the user
                    // doesn't have to click the radio.
                    setMode("new");
                }
            } catch (err) {
                if (alive) setLoadErr(err.message || String(err));
            } finally {
                if (alive) setLoading(false);
            }
        })();
        return () => { alive = false; };
    }, []);

    // ESC to close.
    useEffect(() => {
        function onKey(e) {
            if (e.key === "Escape") onClose();
        }
        document.addEventListener("keydown", onKey);
        return () => document.removeEventListener("keydown", onKey);
    }, [onClose]);

    const submit = useCallback(async (ev) => {
        if (ev) ev.preventDefault();
        if (submitting) return;
        if (!cards || cards.length === 0) {
            setSubmitErr("No moves to save.");
            return;
        }
        setSubmitting(true);
        setSubmitErr(null);
        try {
            let repId = pickedRepId;
            let repName = null;
            if (mode === "new") {
                const trimmed = newName.trim();
                if (!trimmed) {
                    setSubmitErr("Pick a name for the new repertoire.");
                    setSubmitting(false);
                    return;
                }
                const created = await apiPost("/api/repertoires", {
                    name: trimmed,
                    color: newColor,
                });
                repId = created.id;
                repName = created.name;
            } else {
                if (!repId) {
                    setSubmitErr("Pick a repertoire to save into.");
                    setSubmitting(false);
                    return;
                }
                repName = reps.find((r) => r.id === repId)?.name || null;
            }
            const result = await apiPost(
                `/api/repertoires/${repId}/cards/bulk`,
                { cards },
            );
            const created = result.created.length;
            const skipped = result.skipped;
            onDone({ created, skipped, repName });
            onClose();
        } catch (err) {
            setSubmitErr(err.message || String(err));
        } finally {
            setSubmitting(false);
        }
    }, [submitting, cards, mode, pickedRepId, newName, newColor, reps, onDone, onClose]);

    return h("div", {
        class: "save-to-rep-backdrop",
        onClick: (e) => { if (e.target === e.currentTarget) onClose(); },
    },
        h("form", {
            class: "save-to-rep-dialog",
            onSubmit: submit,
        },
            h("div", { class: "save-to-rep-header" },
                h("h3", null, title || "Save line to repertoire"),
                h("button", {
                    type: "button",
                    class: "save-to-rep-close",
                    onClick: onClose,
                    "aria-label": "Close",
                }, "×"),
            ),
            h("div", { class: "save-to-rep-meta muted" },
                `${cards.length} move${cards.length === 1 ? "" : "s"} to save.`
                + " Positions already in the target repertoire are skipped.",
            ),
            loading
                ? h("div", { class: "muted save-to-rep-loading" }, "Loading repertoires…")
                : loadErr
                    ? h("div", { class: "save-to-rep-error" }, `Error: ${loadErr}`)
                    : h(Fragment, null,
                        h("label", { class: "save-to-rep-mode" },
                            h("input", {
                                type: "radio",
                                name: "save-rep-mode",
                                value: "existing",
                                checked: mode === "existing",
                                onChange: () => setMode("existing"),
                                disabled: reps.length === 0,
                            }),
                            " Existing repertoire",
                        ),
                        mode === "existing"
                            ? h("select", {
                                class: "save-to-rep-select",
                                value: pickedRepId,
                                onChange: (e) => setPickedRepId(e.target.value),
                                disabled: reps.length === 0,
                            },
                                reps.map((r) => h("option", {
                                    key: r.id, value: r.id,
                                },
                                    r.folder_name
                                        ? `${r.folder_name} / ${r.name} (${r.card_count})`
                                        : `${r.name} (${r.card_count})`,
                                )),
                            )
                            : null,
                        h("label", { class: "save-to-rep-mode" },
                            h("input", {
                                type: "radio",
                                name: "save-rep-mode",
                                value: "new",
                                checked: mode === "new",
                                onChange: () => setMode("new"),
                            }),
                            " New repertoire",
                        ),
                        mode === "new"
                            ? h("div", { class: "save-to-rep-new" },
                                h("input", {
                                    type: "text",
                                    placeholder: "Repertoire name",
                                    value: newName,
                                    onInput: (e) => setNewName(e.target.value),
                                    autoFocus: reps.length === 0,
                                }),
                                h("div", { class: "save-to-rep-color-row" },
                                    h("label", null,
                                        h("input", {
                                            type: "radio",
                                            name: "save-rep-color",
                                            value: "w",
                                            checked: newColor === "w",
                                            onChange: () => setNewColor("w"),
                                        }),
                                        " White",
                                    ),
                                    h("label", null,
                                        h("input", {
                                            type: "radio",
                                            name: "save-rep-color",
                                            value: "b",
                                            checked: newColor === "b",
                                            onChange: () => setNewColor("b"),
                                        }),
                                        " Black",
                                    ),
                                ),
                            )
                            : null,
                    ),
            submitErr
                ? h("div", { class: "save-to-rep-error" }, submitErr)
                : null,
            h("div", { class: "save-to-rep-actions" },
                h("button", {
                    type: "button",
                    class: "save-to-rep-cancel",
                    onClick: onClose,
                    disabled: submitting,
                }, "Cancel"),
                h("button", {
                    type: "submit",
                    class: "save-to-rep-submit",
                    disabled: submitting || loading,
                }, submitting ? "Saving…" : "Save"),
            ),
        ),
    );
}
