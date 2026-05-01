from __future__ import annotations

import logging
import uuid

from sqlalchemy.orm import Session as DbSession

from gambit.db import SessionLocal
from gambit.db.models import Evaluation, Game, GameReview, MoveFeature, Position

from .context import GameReviewContext, build_review_messages
from .llm import LLMClient
from .persona import DEFAULT_PERSONA, CoachPersona

logger = logging.getLogger(__name__)


def generate_post_game_review(
    game_id: uuid.UUID,
    llm: LLMClient,
    persona: CoachPersona | None = None,
) -> GameReview:
    """Build prompt context, call the LLM, persist the review."""
    persona = persona or DEFAULT_PERSONA
    db: DbSession = SessionLocal()
    try:
        game = db.get(Game, game_id)
        if game is None:
            raise ValueError(f"game {game_id} not found")

        positions = (
            db.query(Position)
            .filter(Position.game_id == game_id)
            .order_by(Position.id.asc())
            .all()
        )
        position_ids = [p.id for p in positions]
        evals = {
            ev.position_id: ev
            for ev in db.query(Evaluation)
            .filter(Evaluation.position_id.in_(position_ids))
            .all()
        }
        mfs = {
            mf.position_id: mf
            for mf in db.query(MoveFeature)
            .filter(MoveFeature.position_id.in_(position_ids))
            .all()
        }

        ctx = GameReviewContext(
            game=game,
            positions=positions,
            evaluations=evals,
            move_features=mfs,
            persona=persona,
        )
        messages = build_review_messages(ctx)
        review_text = llm.generate(messages)

        review = GameReview(
            game_id=game.id,
            model=llm.model_name,
            persona=persona.name,
            prompt=messages,
            review=review_text,
        )
        db.add(review)
        db.commit()
        db.refresh(review)
        return review
    except Exception:
        db.rollback()
        logger.exception("post-game review failed for game %s", game_id)
        raise
    finally:
        db.close()
