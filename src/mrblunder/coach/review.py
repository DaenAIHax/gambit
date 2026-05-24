from __future__ import annotations

import logging
import uuid

from sqlalchemy.orm import Session as DbSession

from mrblunder.db import SessionLocal
from mrblunder.db.models import Evaluation, Game, GameReview, MoveFeature, Position

from .context import GameReviewContext, build_review_messages, find_turning_points
from .llm import LLMClient
from .persona import DEFAULT_PERSONA, CoachPersona
from .validate import (
    build_retry_user_message,
    collect_allowed_san,
    validate_review_text,
)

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
        tps = find_turning_points(ctx)
        allowed_san = collect_allowed_san(ctx, tps)

        review_text = llm.generate(messages)
        validation = validate_review_text(review_text, allowed_san)
        retried = False
        first_issues: list[str] = []
        if not validation.ok:
            first_issues = [iss.detail for iss in validation.issues]
            logger.info(
                "post-game review failed validation for game %s (%d issue(s)); retrying once",
                game_id,
                len(validation.issues),
            )
            retry_msgs = list(messages) + [
                {"role": "assistant", "content": review_text},
                {"role": "user", "content": build_retry_user_message(validation.issues)},
            ]
            review_text = llm.generate(retry_msgs)
            retried = True

        review = GameReview(
            game_id=game.id,
            model=llm.model_name,
            persona=persona.name,
            prompt=messages,
            review=review_text,
            extra={
                "validation_retried": retried,
                "first_attempt_issues": first_issues,
            } if retried else None,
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
