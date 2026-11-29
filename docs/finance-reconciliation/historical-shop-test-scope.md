# Historische Shop-Testdaten

Die Ownerin hat den historischen Shop-Bestand als Testbestand bestätigt. Die lesende Abnahme in Production hat für diesen Bestand 458 private Shop-Bestellungen und drei separat geführte Jahrespläne ermittelt. Zwei der 458 Bestellungen sind Lieferbestellungen von Jahresplänen und keine zusätzlichen Zahlungsvorgänge. Die letzte Shop-Bestellung wurde am 06.10.2026 um 18:14:24 UTC angelegt. Der letzte erfasste Jahresplan wurde am 06.10.2026 um 18:20:41 UTC gekauft.

Die abschließende ID-Liste steht in `lib/historicalShopTests.ts`. Die Datumsangaben beschreiben den Bestand. Die Anwendung klassifiziert anhand der festen IDs und des fachlichen Bezugs, sodass ein später angelegter Auftrag selbst bei rückdatiertem Geschäftsdatum nicht in die Liste fällt.

| Lesend verifizierter Journalbestand | Anzahl | Betrag |
| --- | ---: | ---: |
| LIVE-Testzahlungen zu Shop-Bestellungen | 5 | 104,45 EUR |
| LIVE-Testzahlungen zu Jahresplänen | 3 | 736,82 EUR |
| LIVE-Testerstattungen | 8 | 841,27 EUR |
| Tatsächlich erfasste Stripe-Gebühren zu diesen Vorgängen | 8 | 27,94 EUR |

Die LIVE-Zuordnung beruht auf direkten `event_id`-Verknüpfungen mit gespeicherten, als `recorded` markierten Quellen des GLOA-LIVE-Kontos. Beträge stammen aus dem Journal. Die 451 Bestellungen ohne Zahlungseintrag und die 450 fehlenden lokalen Erstattungssnapshots wurden separat bestätigt, jeweils ohne die zwei Lieferbestellungen der Jahrespläne. Diese Gruppen können sich überschneiden. Eine fehlende Buchung oder ein leerer Snapshot beweist weder eine synthetische Zahlung noch das Ausbleiben einer LIVE-Geldbewegung. Die Anzahl synthetischer Zahlungen ist daher nicht nachgewiesen.

„Geschäftsdaten“ lässt klassifizierte Testzahlungen und Testerstattungen aus den operativen Bewegungen heraus, erhält aber tatsächliche Gebühren und Betriebsausgaben. „Testdaten“ zeigt die zugeordneten Test-Journalpositionen. „Alle Daten“ enthält das vollständige Journal für Abgleich und Export. Der aktuelle Stripe-Abgleich bleibt für alle Ansichten kontoweit. Betriebsausgaben, gespeicherte Dokumente, offene Forderungen und aktuelle Salden bleiben unabhängig von der Shop-Testklassifizierung sichtbar.

Die Änderung ist ein lesender Berichtsfilter. Dafür sind weder eine Migration noch eine Aktualisierung der historischen Produktionszeilen erforderlich.
