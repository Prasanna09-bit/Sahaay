"""Initialize the demo database without replacing existing data."""

from server.db import connect, initialize, seed


def main():
    initialize()
    with connect(write=True) as con:
        seed(con)


if __name__ == "__main__":
    main()
