"""PostgreSQL integration tests and load runs use a fresh, private schema per run."""
import uuid
from contextlib import asynccontextmanager

from sqlalchemy import text
from sqlalchemy.ext.asyncio import async_sessionmaker, create_async_engine
from sqlalchemy.schema import CreateSchema, DropSchema

from app.db.models import Base


@asynccontextmanager
async def isolated_database(url: str):
    # Never include public in search_path. In particular nextval() must resolve
    # to the sequence created for this test, not the application's sequence.
    schema = "mincal_test_" + uuid.uuid4().hex
    engine = create_async_engine(
        url, pool_size=10, max_overflow=0,
        connect_args={"server_settings": {"search_path": schema}},
    )
    try:
        async with engine.begin() as conn:
            await conn.execute(CreateSchema(schema))
            await conn.run_sync(Base.metadata.create_all)
            await conn.execute(text("CREATE SEQUENCE event_version_seq"))
        try:
            yield async_sessionmaker(engine, expire_on_commit=False)
        finally:
            async with engine.begin() as conn:
                await conn.execute(DropSchema(schema, cascade=True))
    finally:
        await engine.dispose()
