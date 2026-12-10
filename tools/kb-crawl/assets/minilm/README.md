# MiniLM tokenizer

The unmodified tokenizer files come from
[Xenova/all-MiniLM-L6-v2 at revision 751bff37182d3f1213fa05d7196b954e230abad9](https://huggingface.co/Xenova/all-MiniLM-L6-v2/tree/751bff37182d3f1213fa05d7196b954e230abad9),
which packages the [Sentence Transformers model](https://huggingface.co/sentence-transformers/all-MiniLM-L6-v2).
They are distributed under the [Apache License 2.0](LICENSE).

| File | SHA-256 |
| --- | --- |
| tokenizer.json | da0e79933b9ed51798a3ae27893d3c5fa4a201126cef75586296df9b4d2c62a0 |
| tokenizer_config.json | 9261e7d79b44c8195c1cada2b453e55b00aeb81e907a6664974b4d7776172ab3 |

The crawler measures unpadded, untruncated encodings, including BERT special
tokens, against the Sentence Transformers model's 256-token input budget.
