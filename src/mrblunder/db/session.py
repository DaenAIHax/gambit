from sqlalchemy import create_engine
from sqlalchemy.orm import Session, sessionmaker

from mrblunder.config import settings

engine = create_engine(settings.sqlalchemy_url, future=True)
SessionLocal = sessionmaker(
    bind=engine,
    autoflush=False,
    expire_on_commit=False,
    class_=Session,
)
