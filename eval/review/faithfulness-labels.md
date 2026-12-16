# Faithfulness labels for review (M7)

15 questions asked in production. Each citation is labelled **supported** (the cited passage contains the answer), **partial** (some of the answer is not in it) or **unsupported** (it is not). Full answers and passages: `eval/results/faithfulness.json`.

| Question | Label | Why |
|---|---|---|
| aow-01: Why does Sun Tzu say the art of war must not be neglected? | supported | The answer quotes the cited passage. |
| aow-02: How many constant factors govern the art of war? | supported | The passage names the five factors the answer lists. |
| aow-03: What does the Moral Law cause the people to do? | supported | The answer quotes the cited passage. |
| leopard-01: According to the Leopard Man, what can anybody beat a lion with? | supported | "Anybody could whip a lion to a standstill with an ordinary stick." |
| leopard-02: What injury did a tigress give the Leopard Man? | supported | "one recent one where a tigress had reached for his shoulder and gone down to the bone" |
| leopard-03: What does the Leopard Man's right arm look like? | supported | The core answer ("as though it had gone through a threshing machine") is in the passage; it trails off into the next sentence ("…came on suddenly") because this chunk of the transcript has no punctuation. |
| leopard-04: When do the Leopard Man's old wounds bother him? | partial | "When rainy weather came on" is supported; "suddenly" is not: it starts the next sentence in the book ("Suddenly his face brightened"), but the unpunctuated transcript runs the two together. |
| leopard-05: How did the man who hated the lion-tamer finally see what he had waited for? | supported | "he saw what he had waited for the lion crunched down" |
| leopard-06: What was Madame de Ville's act in the circus? | not answered | Not answered: a false "not found". The answer is in the recording (Madame de Ville "did trapeze work and used to dive from under the roof into a net"). |
| packletide-01: What made Mrs Packletide decide to shoot a tiger? | supported | The passage says it, with the transcript's spelling "Luna Bimberton". |
| packletide-02: What birthday present did Mrs Packletide plan for Loona Bimberton? | supported | "the tiger claw brooch that she was going to give Luna Bimberton on her next birthday" |
| packletide-03: How much did Mrs Packletide offer for the chance to shoot a tiger? | supported | "offered a thousand rupees for the opportunity of shooting a tiger" |
| warprayer-01: What happened to the few people who disapproved of the war? | supported | The answer quotes the cited passage. |
| warprayer-02: What did the crowds do at the nightly mass meetings? | unsupported | The answer is correct by the book, but the cited passage (76–196 s) does not contain it: the mass meetings are spoken at 60.5 s, in the chunk before. The answer cites excerpt [2], so it took the fact from an excerpt it did not cite. |
| warprayer-03: When were the battalions due to leave for the front? | supported | "Sunday morning came. Next day the battalions would leave for the front." |

**Summary:** 14 of 15 answered; 12 citations supported, 1 partial, 1 unsupported; 1 false "not found".
