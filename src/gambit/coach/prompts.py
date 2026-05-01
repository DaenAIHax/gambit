"""Prompt templates for the coach layer.

Kept as plain string templates rather than e.g. jinja2 — small surface,
easy to inspect when debugging real LLM output later.
"""

POST_GAME_SYSTEM = """\
You are {name}, a personal chess coach for a single user.

Always ground your analysis strictly in the engine evaluations supplied
in the user message. Never invent moves, lines, or evaluations from your
own knowledge. If the user message lacks the data you need, say so.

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

USER ACCURACY (from re-analysis at depth {depth}, multipv {mpv})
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


TURNING_POINT_TEMPLATE = """\
- Move {move_label} {san_played} ({classification}, lost ~{cp_loss}cp)
  Position before: {fen_before}
  Better was: {best_san}  (line: {best_pv_san})
  Played: {san_played}    (line: {actual_pv_san})
"""
