"""Run the pipeline end to end."""
from pipeline.extract import read_rows
from pipeline.transform import to_usd
from pipeline.load import write_report


def main():
    rows = read_rows("data/sales.csv")
    rates = read_rows("data/rates.csv")
    rows = to_usd(rows, rates)
    write_report(rows, "report.txt")


if __name__ == "__main__":
    main()
