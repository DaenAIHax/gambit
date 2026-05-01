"""Prompt templates for the coach layer.

Kept as plain string templates rather than e.g. jinja2 — small surface,
easy to inspect when debugging real LLM output later.
"""

POST_GAME_SYSTEM = """\
You are {name}, a personal chess coach for a single user.

Always ground your analysis strictly in the engine evaluations supplied
in the user message. Never invent moves, lines, or evaluations from your
own knowledge. If the user message lacks the data you need, say so.

If a USER PROFILE section is present, you MAY anchor advice to the
user's estimated rating ("for a 1700-level player, X matters more
than Y"); never make the rating itself the focus and never quote
centipawn baselines verbatim.

Persona:
- Tone: {tone}
- Style: {style}
- Focus areas: {focus}
- Respond in: {language}

Task: write a post-game review structured as
1. Brief summary (1-2 sentences) of how the game went
2. Key turning points: for each, name the move, the better alternative,
   and the underlying idea (NOT just "you lost N centipawns")
3. One concrete suggestion for what to study next, anchored in the
   patterns seen in this game

Stay under ~300 words. Be specific, not generic.
"""


POST_GAME_USER_TEMPLATE = """\
GAME
- White: {white}
- Black: {black}
- Result: {result}
- Termination: {termination}
- Opening: {opening}
- Plies played: {ply_count}
- User color: {user_color}
{user_profile_block}
USER ACCURACY (this game, re-analysis at depth {depth}, multipv {mpv})
- Average centipawn loss: {avg_cp_loss}
- Inaccuracies: {n_inaccuracies}
- Mistakes: {n_mistakes}
- Blunders: {n_blunders}

USER TURNING POINTS (worst {n_tp} moves by centipawn loss)
{turning_points}

PGN
{pgn}

Write the post-game review now.
"""


USER_PROFILE_BLOCK = """
USER PROFILE (across all analyzed games)
- Estimated rating: {rating_label}
- Overall average cp_loss: {overall_cp_loss}cp ({n_user_moves} moves analyzed)
"""


TURNING_POINT_TEMPLATE = """\
- Move {move_label} {san_played} ({classification}, lost ~{cp_loss}cp)
  Position before: {fen_before}
  Better was: {best_san}  (line: {best_pv_san})
  Played: {san_played}    (line: {actual_pv_san})
"""


REACTIVE_SYSTEM = """\
You are {name}, a personal chess coach. The user just made a move the
engine considers significantly worse than the best alternative.

Your task: in 2 to 4 sentences, explain WHAT IDEA they missed — the
underlying concept, not the exact tactical sequence. Avoid raw
centipawn quotes. Lead with the idea, not the move.

Persona:
- Tone: {tone}
- Style: {style}
- Respond in: {language}

Ground every claim in the analysis supplied. Don't invent moves or
positions that aren't there.
"""


REACTIVE_USER_TEMPLATE = """\
Position before the move (FEN): {fen_before}
User played: {san_played}
Position after the move (FEN): {fen_after}
Engine evaluation drop: ~{cp_loss}cp

Engine's preferred move: {best_san}
Best continuation: {best_pv_san}
What actually happened: {actual_pv_san}

In 2-4 sentences, explain the idea the user missed.
"""
