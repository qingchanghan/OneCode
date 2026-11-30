import unittest
import sys
from pathlib import Path
sys.path.insert(0,str(Path(__file__).resolve().parents[1]/"Sources/HarnessDesk/Resources"))
from rthprice import normalise

class PlatformPrices(unittest.TestCase):
    def row(self,band="default",value="0.01",unit="元/千Token"):
        return dict(context_range=band,price_unit=unit,prompt_price=value,
            completion_price="0.2",cache_read_price="0",cache_write_price="0.003")

    def test_units_duplicates_and_tiers(self):
        base=self.row("0-272k")
        data=normalise([base,base,self.row("272k-1024k","0.02")])
        self.assertEqual(data["input"],10)
        self.assertEqual(data["cacheWrite"],3)
        self.assertEqual(data["tiers"][0]["abovePromptTokens"],272000)
        self.assertEqual(data["tiers"][0]["input"],20)
        self.assertNotIn("cacheWrite5m",data)
        self.assertEqual(normalise([self.row(unit="元/百万token")])["input"],0.01)

    def test_ambiguous_units_or_overlapping_specs(self):
        for bad in ([self.row(unit="元/次")],[self.row(),self.row(value="1")],
                    [self.row("0-100k"),self.row("99k-200k")], [self.row(value="NaN")]):
            with self.subTest(rows=bad), self.assertRaises(ValueError):
                normalise(bad)

if __name__=="__main__":
    unittest.main()
