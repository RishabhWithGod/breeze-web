from sqlalchemy import text

from app.db.session import engine


def check_database():
    with engine.connect() as connection:
        return connection.execute(
            text("SELECT 1")
        ).scalar_one()


if __name__ == "__main__":
    print("Database check:", check_database())