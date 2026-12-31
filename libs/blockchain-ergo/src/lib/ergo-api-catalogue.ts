/**
 * Static Ergo Node REST operation catalogue.
 * Development reference: Ergo Node API 6.0.9, OpenAPI 3.0.2,
 * ergoplatform/ergo@cf631e4c6abc6a50a559964272ee7e603cc2b12b.
 * This catalogue is intentionally not fetched at runtime and does not pin node versions.
 */
export interface ErgoApiParameter {
  readonly name: string;
  readonly in: 'path' | 'query';
  readonly required: boolean;
  readonly type?: string;
  readonly format?: string;
  readonly description?: string;
  readonly example?: unknown;
  readonly default?: unknown;
}

export interface ErgoApiOperation {
  readonly method: 'GET' | 'POST' | 'HEAD';
  readonly path: string;
  readonly operationId: string;
  readonly description: string;
  readonly pathParameters: readonly ErgoApiParameter[];
  readonly queryParameters: readonly ErgoApiParameter[];
  readonly requestBody?: { readonly required: boolean; readonly contentType: string; readonly schema: string };
  readonly responseContentType?: string;
  readonly responseSchema?: string;
  readonly executionMode: 'quorum' | 'forward';
  readonly consensusStrategy?: 'quorum-relative-minimum';
  readonly indexingRequirement: 'none' | 'block-store' | 'utxo' | 'mempool' | 'indexer';
}

export const ERGO_API_SPEC = Object.freeze({
  version: '6.0.9',
  openApiVersion: '3.0.2',
  sourceRevision: 'cf631e4c6abc6a50a559964272ee7e603cc2b12b',
});

export const ERGO_EXCLUDED_CATEGORIES = Object.freeze(['nipopow', 'peers', 'wallet', 'mining', 'script', 'node', 'scan'] as const);

export const ERGO_UNSUPPORTED_OPERATIONS = Object.freeze([
  { method: 'GET', path: '/utils/seed', reason: 'Returns random data; provider responses are intentionally nondeterministic.' },
  { method: 'GET', path: '/utils/seed/{length}', reason: 'Returns random data; provider responses are intentionally nondeterministic.' },
  { method: 'POST', path: '/blocks', reason: 'Submits a mined block and mutates node chain state.' },
] as const);

export const ERGO_API_OPERATIONS: readonly ErgoApiOperation[] = Object.freeze([
  {
    "method": "GET",
    "path": "/blocks",
    "operationId": "getHeaderIds",
    "description": "Get an array of header ids (hex encoded) for the given range of blockchain block heights. Returns a page of the whole list starting from `offset` and containing `limit` items.",
    "pathParameters": [],
    "queryParameters": [
      {
        "name": "limit",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "The number of items in list to return",
        "default": 50
      },
      {
        "name": "offset",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "The first block height to include in the list",
        "default": 0
      }
    ],
    "responseContentType": "application/json",
    "responseSchema": "array",
    "executionMode": "quorum",
    "indexingRequirement": "block-store"
  },
  {
    "method": "GET",
    "path": "/blocks/at/{blockHeight}",
    "operationId": "getFullBlockAt",
    "description": "Get header ids at the given height Returns locally stored header ids, including forks. A retained raw row above the selected best-header height may still be returned after invalidation; its first id is not a selected-chain header.",
    "pathParameters": [
      {
        "name": "blockHeight",
        "in": "path",
        "required": true,
        "type": "integer",
        "format": "int32",
        "description": "Height of a block to retrieve header ids"
      }
    ],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "array",
    "executionMode": "quorum",
    "indexingRequirement": "block-store"
  },
  {
    "method": "GET",
    "path": "/blocks/chainSlice",
    "operationId": "getChainSlice",
    "description": "Get headers in a specified range of heights",
    "pathParameters": [],
    "queryParameters": [
      {
        "name": "fromHeight",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "Min header height (start of the range)",
        "default": 0
      },
      {
        "name": "toHeight",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "Max header height of the range (last header height then omitted)",
        "default": -1
      }
    ],
    "responseContentType": "application/json",
    "responseSchema": "array",
    "executionMode": "quorum",
    "indexingRequirement": "block-store"
  },
  {
    "method": "GET",
    "path": "/blocks/{headerId}",
    "operationId": "getFullBlockById",
    "description": "Get the full block info by a given header id",
    "pathParameters": [
      {
        "name": "headerId",
        "in": "path",
        "required": true,
        "type": "string",
        "description": "ID of the header the wanted block"
      }
    ],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "FullBlock",
    "executionMode": "quorum",
    "indexingRequirement": "block-store"
  },
  {
    "method": "POST",
    "path": "/blocks/headerIds",
    "operationId": "getFullBlockByIds",
    "description": "Get full blocks by given header ids",
    "pathParameters": [],
    "queryParameters": [],
    "requestBody": {
      "required": true,
      "contentType": "application/json",
      "schema": "array"
    },
    "responseContentType": "application/json",
    "responseSchema": "array",
    "executionMode": "quorum",
    "indexingRequirement": "block-store"
  },
  {
    "method": "GET",
    "path": "/blocks/{headerId}/header",
    "operationId": "getBlockHeaderById",
    "description": "Get the block header info by a given header id",
    "pathParameters": [
      {
        "name": "headerId",
        "in": "path",
        "required": true,
        "type": "string",
        "description": "ID of a wanted block header"
      }
    ],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "BlockHeader",
    "executionMode": "quorum",
    "indexingRequirement": "block-store"
  },
  {
    "method": "GET",
    "path": "/blocks/{headerId}/transactions",
    "operationId": "getBlockTransactionsById",
    "description": "Get the block transactions info by a given signature",
    "pathParameters": [
      {
        "name": "headerId",
        "in": "path",
        "required": true,
        "type": "string",
        "description": "ID of a wanted block transactions"
      }
    ],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "BlockTransactions",
    "executionMode": "quorum",
    "indexingRequirement": "block-store"
  },
  {
    "method": "GET",
    "path": "/blocks/{headerId}/proofFor/{txId}",
    "operationId": "getProofForTx",
    "description": "Get Merkle proof for transaction",
    "pathParameters": [
      {
        "name": "headerId",
        "in": "path",
        "required": true,
        "type": "string",
        "description": "ID of a wanted block transactions"
      },
      {
        "name": "txId",
        "in": "path",
        "required": true,
        "type": "string",
        "description": "ID of a wanted transaction"
      }
    ],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "MerkleProof",
    "executionMode": "quorum",
    "indexingRequirement": "block-store"
  },
  {
    "method": "GET",
    "path": "/blocks/lastHeaders/{count}",
    "operationId": "getLastHeaders",
    "description": "Get the last headers objects",
    "pathParameters": [
      {
        "name": "count",
        "in": "path",
        "required": true,
        "type": "number",
        "description": "a number of block headers to return"
      }
    ],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "array",
    "executionMode": "quorum",
    "indexingRequirement": "block-store"
  },
  {
    "method": "GET",
    "path": "/blocks/modifier/{modifierId}",
    "operationId": "getModifierById",
    "description": "Get the persistent modifier by its id",
    "pathParameters": [
      {
        "name": "modifierId",
        "in": "path",
        "required": true,
        "type": "string",
        "description": "ID of a wanted modifier"
      }
    ],
    "queryParameters": [],
    "responseSchema": "object",
    "executionMode": "quorum",
    "indexingRequirement": "block-store"
  },
  {
    "method": "GET",
    "path": "/info",
    "operationId": "getNodeInfo",
    "description": "Get the information about the Node",
    "pathParameters": [],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "NodeInfo",
    "executionMode": "quorum",
    "consensusStrategy": "quorum-relative-minimum",
    "indexingRequirement": "none"
  },
  {
    "method": "POST",
    "path": "/transactions",
    "operationId": "sendTransaction",
    "description": "Submit an Ergo transaction to unconfirmed pool to send it over the network",
    "pathParameters": [],
    "queryParameters": [],
    "requestBody": {
      "required": true,
      "contentType": "application/json",
      "schema": "ErgoTransaction"
    },
    "responseContentType": "application/json",
    "responseSchema": "TransactionId",
    "executionMode": "forward",
    "indexingRequirement": "none"
  },
  {
    "method": "POST",
    "path": "/transactions/bytes",
    "operationId": "sendTransactionAsBytes",
    "description": "Submit an Ergo transaction given as hex-encoded transaction bytes to unconfirmed pool to send it over the network",
    "pathParameters": [],
    "queryParameters": [],
    "requestBody": {
      "required": true,
      "contentType": "application/json",
      "schema": "string"
    },
    "responseContentType": "application/json",
    "responseSchema": "TransactionId",
    "executionMode": "forward",
    "indexingRequirement": "none"
  },
  {
    "method": "POST",
    "path": "/transactions/check",
    "operationId": "checkTransaction",
    "description": "Checks an Ergo transaction without sending it over the network. Checks that transaction is valid and its inputs are in the UTXO set. Returns transaction identifier if the transaction is passing the checks.",
    "pathParameters": [],
    "queryParameters": [],
    "requestBody": {
      "required": true,
      "contentType": "application/json",
      "schema": "ErgoTransaction"
    },
    "responseContentType": "application/json",
    "responseSchema": "TransactionId",
    "executionMode": "quorum",
    "indexingRequirement": "none"
  },
  {
    "method": "POST",
    "path": "/transactions/checkBytes",
    "operationId": "checkTransactionAsBytes",
    "description": "Checks an Ergo transaction without sending it over the network given in form of hex-encoded transaction bytes. Checks that transaction is valid and its inputs are in the UTXO set. Returns transaction identifier if the transaction is passing the checks.",
    "pathParameters": [],
    "queryParameters": [],
    "requestBody": {
      "required": true,
      "contentType": "application/json",
      "schema": "string"
    },
    "responseContentType": "application/json",
    "responseSchema": "TransactionId",
    "executionMode": "quorum",
    "indexingRequirement": "none"
  },
  {
    "method": "GET",
    "path": "/transactions/unconfirmed",
    "operationId": "getUnconfirmedTransactions",
    "description": "Get current pool of the unconfirmed transactions pool",
    "pathParameters": [],
    "queryParameters": [
      {
        "name": "limit",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "The number of items in list to return",
        "default": 50
      },
      {
        "name": "offset",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "The number of items in list to skip",
        "default": 0
      }
    ],
    "responseContentType": "application/json",
    "responseSchema": "TransactionsWithInputBoxes",
    "executionMode": "quorum",
    "indexingRequirement": "mempool"
  },
  {
    "method": "HEAD",
    "path": "/transactions/unconfirmed/{txId}",
    "operationId": "checkUnconfirmedTransaction",
    "description": "Check if given transaction is unconfirmed in pool",
    "pathParameters": [
      {
        "name": "txId",
        "in": "path",
        "required": true,
        "type": "string",
        "description": "ID of a transaction in question"
      }
    ],
    "queryParameters": [],
    "responseSchema": "object",
    "executionMode": "quorum",
    "indexingRequirement": "mempool"
  },
  {
    "method": "GET",
    "path": "/transactions/unconfirmed/byTransactionId/{txId}",
    "operationId": "getUnconfirmedTransactionById",
    "description": "Get unconfirmed transaction from pool",
    "pathParameters": [
      {
        "name": "txId",
        "in": "path",
        "required": true,
        "type": "string",
        "description": "ID of a transaction in question"
      }
    ],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "ErgoTransactionWithInputBoxes",
    "executionMode": "quorum",
    "indexingRequirement": "mempool"
  },
  {
    "method": "GET",
    "path": "/transactions/unconfirmed/transactionIds",
    "operationId": "getUnconfirmedTxIds",
    "description": "Get list of unconfirmed transactions ids",
    "pathParameters": [],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "array",
    "executionMode": "quorum",
    "indexingRequirement": "mempool"
  },
  {
    "method": "POST",
    "path": "/transactions/unconfirmed/byTransactionIds",
    "operationId": "getUnconfirmedTxsByIds",
    "description": "Get list of unconfirmed transactions by their ids",
    "pathParameters": [],
    "queryParameters": [],
    "requestBody": {
      "required": true,
      "contentType": "application/json",
      "schema": "array"
    },
    "responseContentType": "application/json",
    "responseSchema": "array",
    "executionMode": "quorum",
    "indexingRequirement": "mempool"
  },
  {
    "method": "POST",
    "path": "/transactions/unconfirmed/byErgoTree",
    "operationId": "getUnconfirmedTransactionsByErgoTree",
    "description": "Finds unconfirmed transactions by ErgoTree hex of one of its output or input boxes (if present in UtxoState)",
    "pathParameters": [],
    "queryParameters": [
      {
        "name": "limit",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "The number of items in list to return",
        "default": 50
      },
      {
        "name": "offset",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "The number of items in list to skip",
        "default": 0
      }
    ],
    "requestBody": {
      "required": true,
      "contentType": "application/json",
      "schema": "string"
    },
    "responseContentType": "application/json",
    "responseSchema": "ErgoTransactionWithInputBoxes",
    "executionMode": "quorum",
    "indexingRequirement": "mempool"
  },
  {
    "method": "GET",
    "path": "/transactions/unconfirmed/inputs/byBoxId/{boxId}",
    "operationId": "getUnconfirmedTransactionInputBoxById",
    "description": "Get input box from unconfirmed transactions in pool",
    "pathParameters": [
      {
        "name": "boxId",
        "in": "path",
        "required": true,
        "type": "string",
        "description": "ID of an input box in question"
      }
    ],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "IndexedErgoBox",
    "executionMode": "quorum",
    "indexingRequirement": "mempool"
  },
  {
    "method": "GET",
    "path": "/transactions/unconfirmed/outputs/byBoxId/{boxId}",
    "operationId": "getUnconfirmedTransactionOutputBoxById",
    "description": "Get output box from unconfirmed transactions in pool",
    "pathParameters": [
      {
        "name": "boxId",
        "in": "path",
        "required": true,
        "type": "string",
        "description": "ID of an output box in question"
      }
    ],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "ErgoTransactionOutput",
    "executionMode": "quorum",
    "indexingRequirement": "mempool"
  },
  {
    "method": "POST",
    "path": "/transactions/unconfirmed/outputs/byErgoTree",
    "operationId": "getUnconfirmedTransactionOutputBoxesByErgoTree",
    "description": "Finds all output boxes by ErgoTree hex among unconfirmed transactions",
    "pathParameters": [],
    "queryParameters": [
      {
        "name": "limit",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "The number of items in list to return",
        "default": 50
      },
      {
        "name": "offset",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "The number of items in list to skip",
        "default": 0
      }
    ],
    "requestBody": {
      "required": true,
      "contentType": "application/json",
      "schema": "string"
    },
    "responseContentType": "application/json",
    "responseSchema": "array",
    "executionMode": "quorum",
    "indexingRequirement": "mempool"
  },
  {
    "method": "GET",
    "path": "/transactions/unconfirmed/outputs/byTokenId/{tokenId}",
    "operationId": "getUnconfirmedTransactionOutputBoxesByTokenId",
    "description": "Get output box from unconfirmed transactions in pool by tokenId",
    "pathParameters": [
      {
        "name": "tokenId",
        "in": "path",
        "required": true,
        "type": "string",
        "description": "ID of a token in question"
      }
    ],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "array",
    "executionMode": "quorum",
    "indexingRequirement": "mempool"
  },
  {
    "method": "POST",
    "path": "/transactions/unconfirmed/outputs/byRegisters",
    "operationId": "getUnconfirmedTransactionOutputBoxesByRegisters",
    "description": "Finds all output boxes among unconfirmed transactions that contain given registers",
    "pathParameters": [],
    "queryParameters": [
      {
        "name": "limit",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "The number of items in list to return",
        "default": 50
      },
      {
        "name": "offset",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "The number of items in list to skip",
        "default": 0
      }
    ],
    "requestBody": {
      "required": true,
      "contentType": "application/json",
      "schema": "Registers"
    },
    "responseContentType": "application/json",
    "responseSchema": "array",
    "executionMode": "quorum",
    "indexingRequirement": "mempool"
  },
  {
    "method": "GET",
    "path": "/transactions/poolHistogram",
    "operationId": "getFeeHistogram",
    "description": "Get histogram (waittime, (n_trans, sum(fee)) for transactions in mempool. It contains \"bins\"+1 bins, where i-th elements corresponds to transaction with wait time [i*maxtime/bins, (i+1)*maxtime/bins), and last bin corresponds to the transactions with wait time >= maxtime.",
    "pathParameters": [],
    "queryParameters": [
      {
        "name": "bins",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "The number of bins in histogram",
        "default": 10
      },
      {
        "name": "maxtime",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int64",
        "description": "Maximal wait time in milliseconds",
        "default": 60000
      }
    ],
    "responseContentType": "application/json",
    "responseSchema": "FeeHistogram",
    "executionMode": "quorum",
    "indexingRequirement": "mempool"
  },
  {
    "method": "GET",
    "path": "/transactions/getFee",
    "operationId": "getRecommendedFee",
    "description": "Get recommended fee (in nanoErgs) for a transaction with specified size (in bytes) to be proceeded in specified time (in minutes)",
    "pathParameters": [],
    "queryParameters": [
      {
        "name": "waitTime",
        "in": "query",
        "required": true,
        "type": "integer",
        "format": "int32",
        "description": "Maximum transaction wait time in minutes",
        "default": 1
      },
      {
        "name": "txSize",
        "in": "query",
        "required": true,
        "type": "integer",
        "format": "int32",
        "description": "Transaction size",
        "default": 100
      }
    ],
    "responseContentType": "application/json",
    "responseSchema": "integer",
    "executionMode": "quorum",
    "indexingRequirement": "mempool"
  },
  {
    "method": "GET",
    "path": "/transactions/waitTime",
    "operationId": "getExpectedWaitTime",
    "description": "Get expected wait time for the transaction with specified fee and size",
    "pathParameters": [],
    "queryParameters": [
      {
        "name": "fee",
        "in": "query",
        "required": true,
        "type": "integer",
        "format": "int32",
        "description": "Transaction fee (in nanoErgs)",
        "default": 1
      },
      {
        "name": "txSize",
        "in": "query",
        "required": true,
        "type": "integer",
        "format": "int32",
        "description": "Transaction size",
        "default": 100
      }
    ],
    "responseContentType": "application/json",
    "responseSchema": "integer",
    "executionMode": "quorum",
    "indexingRequirement": "mempool"
  },
  {
    "method": "GET",
    "path": "/utils/address/{address}",
    "operationId": "CheckAddressValidityWithGet",
    "description": "Check address validity (prefer POST request as addresses can be too big)",
    "pathParameters": [
      {
        "name": "address",
        "in": "path",
        "required": true,
        "description": "address to check"
      }
    ],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "AddressValidity",
    "executionMode": "quorum",
    "indexingRequirement": "none"
  },
  {
    "method": "POST",
    "path": "/utils/address",
    "operationId": "CheckAddressValidity",
    "description": "Checks address validity",
    "pathParameters": [],
    "queryParameters": [],
    "requestBody": {
      "required": true,
      "contentType": "application/json",
      "schema": "string"
    },
    "responseContentType": "application/json",
    "responseSchema": "AddressValidity",
    "executionMode": "quorum",
    "indexingRequirement": "none"
  },
  {
    "method": "GET",
    "path": "/utils/addressToRaw/{address}",
    "operationId": "AddressToRaw",
    "description": "Convert Pay-To-Public-Key Address to raw representation (hex-encoded serialized curve point)",
    "pathParameters": [
      {
        "name": "address",
        "in": "path",
        "required": true,
        "description": "address to extract public key from"
      }
    ],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "string",
    "executionMode": "quorum",
    "indexingRequirement": "none"
  },
  {
    "method": "GET",
    "path": "/utils/rawToAddress/{pubkeyHex}",
    "operationId": "RawToAddress",
    "description": "Generate Pay-To-Public-Key address from hex-encoded raw pubkey (secp256k1 serialized point)",
    "pathParameters": [
      {
        "name": "pubkeyHex",
        "in": "path",
        "required": true,
        "type": "string",
        "description": "public key to get address from",
        "example": "02a7955281885bf0f0ca4a48678848cad8dc5b328ce8bc1d4481d041c98e891ff3"
      }
    ],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "ErgoAddress",
    "executionMode": "quorum",
    "indexingRequirement": "none"
  },
  {
    "method": "GET",
    "path": "/utils/ergoTreeToAddress/{ergoTreeHex}",
    "operationId": "ErgoTreeToAddressWithGet",
    "description": "Generate Ergo address from hex-encoded ErgoTree (prefer POST request as ErgoTree can be too big)",
    "pathParameters": [
      {
        "name": "ergoTreeHex",
        "in": "path",
        "required": true,
        "type": "string",
        "description": "ErgoTree to derive an address from",
        "example": "100204a00b08cd021cf943317b0fdb50f60892a46b9132b9ced337c7de79248b104b293d9f1f078eea02d192a39a8cc7a70173007301"
      }
    ],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "ErgoAddress",
    "executionMode": "quorum",
    "indexingRequirement": "none"
  },
  {
    "method": "POST",
    "path": "/utils/ergoTreeToAddress",
    "operationId": "ErgoTreeToAddress",
    "description": "Generate Ergo address from hex-encoded ErgoTree",
    "pathParameters": [],
    "queryParameters": [],
    "requestBody": {
      "required": true,
      "contentType": "application/json",
      "schema": "string"
    },
    "responseContentType": "application/json",
    "responseSchema": "ErgoAddress",
    "executionMode": "quorum",
    "indexingRequirement": "none"
  },
  {
    "method": "POST",
    "path": "/utils/hash/blake2b",
    "operationId": "hashBlake2b",
    "description": "Return Blake2b hash of specified message",
    "pathParameters": [],
    "queryParameters": [],
    "requestBody": {
      "required": true,
      "contentType": "application/json",
      "schema": "string"
    },
    "responseContentType": "application/json",
    "responseSchema": "string",
    "executionMode": "quorum",
    "indexingRequirement": "none"
  },
  {
    "method": "POST",
    "path": "/utxo/getBoxesBinaryProof",
    "operationId": "getBoxesBinaryProof",
    "description": "Get serialized batch proof for given set of boxes",
    "pathParameters": [],
    "queryParameters": [],
    "requestBody": {
      "required": true,
      "contentType": "application/json",
      "schema": "array"
    },
    "responseContentType": "application/json",
    "responseSchema": "SerializedAdProof",
    "executionMode": "quorum",
    "indexingRequirement": "utxo"
  },
  {
    "method": "GET",
    "path": "/utxo/byId/{boxId}",
    "operationId": "getBoxById",
    "description": "Get box contents for a box by a unique identifier.",
    "pathParameters": [
      {
        "name": "boxId",
        "in": "path",
        "required": true,
        "type": "string",
        "description": "ID of a wanted box"
      }
    ],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "ErgoTransactionOutput",
    "executionMode": "quorum",
    "indexingRequirement": "utxo"
  },
  {
    "method": "GET",
    "path": "/utxo/byIdBinary/{boxId}",
    "operationId": "getBoxByIdBinary",
    "description": "Get serialized box from UTXO pool in Base16 encoding by an identifier.",
    "pathParameters": [
      {
        "name": "boxId",
        "in": "path",
        "required": true,
        "type": "string",
        "description": "ID of a wanted box"
      }
    ],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "SerializedBox",
    "executionMode": "quorum",
    "indexingRequirement": "utxo"
  },
  {
    "method": "GET",
    "path": "/utxo/withPool/byId/{boxId}",
    "operationId": "getBoxWithPoolById",
    "description": "Get box contents for a box by a unique identifier, from UTXO set and also the mempool.",
    "pathParameters": [
      {
        "name": "boxId",
        "in": "path",
        "required": true,
        "type": "string",
        "description": "ID of a box to obtain"
      }
    ],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "ErgoTransactionOutput",
    "executionMode": "quorum",
    "indexingRequirement": "utxo"
  },
  {
    "method": "POST",
    "path": "/utxo/withPool/byIds",
    "operationId": "getBoxWithPoolByIds",
    "description": "Get boxes for ids provided, from UTXO or the mempool.",
    "pathParameters": [],
    "queryParameters": [],
    "requestBody": {
      "required": true,
      "contentType": "application/json",
      "schema": "array"
    },
    "responseContentType": "application/json",
    "responseSchema": "array",
    "executionMode": "quorum",
    "indexingRequirement": "utxo"
  },
  {
    "method": "GET",
    "path": "/utxo/withPool/byIdBinary/{boxId}",
    "operationId": "getBoxWithPoolByIdBinary",
    "description": "Get serialized box in Base16 encoding by an identifier, considering also the mempool.",
    "pathParameters": [
      {
        "name": "boxId",
        "in": "path",
        "required": true,
        "type": "string",
        "description": "ID of a wanted box"
      }
    ],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "SerializedBox",
    "executionMode": "quorum",
    "indexingRequirement": "utxo"
  },
  {
    "method": "GET",
    "path": "/utxo/getSnapshotsInfo",
    "operationId": "getSnapshotsInfo",
    "description": "Get information about locally stored UTXO snapshots",
    "pathParameters": [],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "SnapshotsInfo",
    "executionMode": "quorum",
    "indexingRequirement": "utxo"
  },
  {
    "method": "GET",
    "path": "/utxo/genesis",
    "operationId": "genesisBoxes",
    "description": "Get genesis boxes (boxes existed before the very first block)",
    "pathParameters": [],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "array",
    "executionMode": "quorum",
    "indexingRequirement": "utxo"
  },
  {
    "method": "GET",
    "path": "/emission/at/{blockHeight}",
    "operationId": "emissionAt",
    "description": "Get emission data for a given height",
    "pathParameters": [
      {
        "name": "blockHeight",
        "in": "path",
        "required": true,
        "type": "integer",
        "format": "int32",
        "description": "Height to get emission data for"
      }
    ],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "EmissionInfo",
    "executionMode": "quorum",
    "indexingRequirement": "none"
  },
  {
    "method": "GET",
    "path": "/emission/scripts",
    "operationId": "emissionScripts",
    "description": "Print emission-related scripts",
    "pathParameters": [],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "EmissionScripts",
    "executionMode": "quorum",
    "indexingRequirement": "none"
  },
  {
    "method": "GET",
    "path": "/blockchain/indexedHeight",
    "operationId": "getIndexedHeight",
    "description": "Get current indexed block height. (The indexer has processed all blocks up to this height.)",
    "pathParameters": [],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "object",
    "executionMode": "quorum",
    "indexingRequirement": "indexer"
  },
  {
    "method": "GET",
    "path": "/blockchain/block/byHeaderId/{headerId}",
    "operationId": "getBlockByHeaderId",
    "description": "Get an indexed block by its header ID.",
    "pathParameters": [
      {
        "name": "headerId",
        "in": "path",
        "required": true,
        "description": "The header ID of the block to retrieve."
      }
    ],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "IndexedFullBlock",
    "executionMode": "quorum",
    "indexingRequirement": "indexer"
  },
  {
    "method": "POST",
    "path": "/blockchain/block/byHeaderIds",
    "operationId": "getBlocksByHeaderIds",
    "description": "Get an array of indexed blocks by their header IDs.",
    "pathParameters": [],
    "queryParameters": [],
    "requestBody": {
      "required": true,
      "contentType": "application/json",
      "schema": "array"
    },
    "responseContentType": "application/json",
    "responseSchema": "array",
    "executionMode": "quorum",
    "indexingRequirement": "indexer"
  },
  {
    "method": "GET",
    "path": "/blockchain/transaction/byId/{txId}",
    "operationId": "getTxById",
    "description": "Retrieve a transaction by its id",
    "pathParameters": [
      {
        "name": "txId",
        "in": "path",
        "required": true,
        "type": "string",
        "description": "id of the wanted transaction"
      }
    ],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "IndexedErgoTransaction",
    "executionMode": "quorum",
    "indexingRequirement": "indexer"
  },
  {
    "method": "GET",
    "path": "/blockchain/transaction/byIndex/{txIndex}",
    "operationId": "getTxByIndex",
    "description": "Retrieve a transaction by global index number",
    "pathParameters": [
      {
        "name": "txIndex",
        "in": "path",
        "required": true,
        "type": "number",
        "description": "index of the wanted transaction"
      }
    ],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "IndexedErgoTransaction",
    "executionMode": "quorum",
    "indexingRequirement": "indexer"
  },
  {
    "method": "POST",
    "path": "/blockchain/transaction/byAddress",
    "operationId": "getTxsByAddress",
    "description": "Retrieve transactions by their associated address",
    "pathParameters": [],
    "queryParameters": [
      {
        "name": "offset",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "amount of elements to skip from the start",
        "default": 0
      },
      {
        "name": "limit",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "amount of elements to retrieve",
        "default": 5
      }
    ],
    "requestBody": {
      "required": true,
      "contentType": "application/json",
      "schema": "string"
    },
    "responseContentType": "application/json",
    "responseSchema": "object",
    "executionMode": "quorum",
    "indexingRequirement": "indexer"
  },
  {
    "method": "GET",
    "path": "/blockchain/transaction/range",
    "operationId": "getTxRange",
    "description": "Get a range of transaction ids",
    "pathParameters": [],
    "queryParameters": [
      {
        "name": "offset",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "amount of elements to skip from the start",
        "default": 0
      },
      {
        "name": "limit",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "amount of elements to retrieve",
        "default": 5
      }
    ],
    "responseContentType": "application/json",
    "responseSchema": "array",
    "executionMode": "quorum",
    "indexingRequirement": "indexer"
  },
  {
    "method": "GET",
    "path": "/blockchain/box/byId/{boxId}",
    "operationId": "getIndexedBoxById",
    "description": "Retrieve a box by its id",
    "pathParameters": [
      {
        "name": "boxId",
        "in": "path",
        "required": true,
        "type": "string",
        "description": "id of the wanted box"
      }
    ],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "IndexedErgoBox",
    "executionMode": "quorum",
    "indexingRequirement": "indexer"
  },
  {
    "method": "GET",
    "path": "/blockchain/box/byIndex/{boxIndex}",
    "operationId": "getBoxByIndex",
    "description": "Retrieve a box by global index number",
    "pathParameters": [
      {
        "name": "boxIndex",
        "in": "path",
        "required": true,
        "type": "number",
        "description": "index of the wanted box"
      }
    ],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "IndexedErgoBox",
    "executionMode": "quorum",
    "indexingRequirement": "indexer"
  },
  {
    "method": "GET",
    "path": "/blockchain/box/byTokenId/{tokenId}",
    "operationId": "getBoxesByTokenId",
    "description": "Retrieve boxes by an associated token id",
    "pathParameters": [
      {
        "name": "tokenId",
        "in": "path",
        "required": true,
        "description": "id of the token"
      }
    ],
    "queryParameters": [
      {
        "name": "offset",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "amount of elements to skip from the start",
        "default": 0
      },
      {
        "name": "limit",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "amount of elements to retrieve",
        "default": 5
      }
    ],
    "responseContentType": "application/json",
    "responseSchema": "object",
    "executionMode": "quorum",
    "indexingRequirement": "indexer"
  },
  {
    "method": "GET",
    "path": "/blockchain/box/unspent/byTokenId/{tokenId}",
    "operationId": "getBoxesByTokenIdUnspent",
    "description": "Retrieve unspent boxes by an associated token id",
    "pathParameters": [
      {
        "name": "tokenId",
        "in": "path",
        "required": true,
        "description": "id of the token"
      }
    ],
    "queryParameters": [
      {
        "name": "offset",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "amount of elements to skip from the start",
        "default": 0
      },
      {
        "name": "limit",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "amount of elements to retrieve",
        "default": 5
      },
      {
        "name": "sortDirection",
        "in": "query",
        "required": false,
        "type": "string",
        "description": "desc = new boxes first ; asc = old boxes first",
        "default": "desc"
      },
      {
        "name": "includeUnconfirmed",
        "in": "query",
        "required": false,
        "type": "boolean",
        "description": "if true include unconfirmed transactions from mempool",
        "default": false
      },
      {
        "name": "excludeMempoolSpent",
        "in": "query",
        "required": false,
        "type": "boolean",
        "description": "if true exclude spent inputs from mempool",
        "default": false
      }
    ],
    "responseContentType": "application/json",
    "responseSchema": "array",
    "executionMode": "quorum",
    "indexingRequirement": "indexer"
  },
  {
    "method": "POST",
    "path": "/blockchain/box/byAddress",
    "operationId": "getBoxesByAddress",
    "description": "Retrieve boxes by their associated address",
    "pathParameters": [],
    "queryParameters": [
      {
        "name": "offset",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "amount of elements to skip from the start",
        "default": 0
      },
      {
        "name": "limit",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "amount of elements to retrieve",
        "default": 5
      }
    ],
    "requestBody": {
      "required": true,
      "contentType": "application/json",
      "schema": "string"
    },
    "responseContentType": "application/json",
    "responseSchema": "object",
    "executionMode": "quorum",
    "indexingRequirement": "indexer"
  },
  {
    "method": "POST",
    "path": "/blockchain/box/unspent/byAddress",
    "operationId": "getBoxesByAddressUnspent",
    "description": "Retrieve unspent boxes by their associated address",
    "pathParameters": [],
    "queryParameters": [
      {
        "name": "offset",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "amount of elements to skip from the start",
        "default": 0
      },
      {
        "name": "limit",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "amount of elements to retrieve",
        "default": 5
      },
      {
        "name": "sortDirection",
        "in": "query",
        "required": false,
        "type": "string",
        "description": "desc = new boxes first ; asc = old boxes first",
        "default": "desc"
      },
      {
        "name": "includeUnconfirmed",
        "in": "query",
        "required": false,
        "type": "boolean",
        "description": "if true include unconfirmed transactions from mempool",
        "default": false
      },
      {
        "name": "excludeMempoolSpent",
        "in": "query",
        "required": false,
        "type": "boolean",
        "description": "if true exclude spent inputs from mempool",
        "default": false
      }
    ],
    "requestBody": {
      "required": true,
      "contentType": "application/json",
      "schema": "string"
    },
    "responseContentType": "application/json",
    "responseSchema": "array",
    "executionMode": "quorum",
    "indexingRequirement": "indexer"
  },
  {
    "method": "GET",
    "path": "/blockchain/box/byTemplateHash/{hash}",
    "operationId": "getBoxesByTemplateHash",
    "description": "Retrieve boxes by their contract template hash",
    "pathParameters": [
      {
        "name": "hash",
        "in": "path",
        "required": true,
        "description": "blake2b256 hash of an ErgoTree template encoded in base 16"
      }
    ],
    "queryParameters": [
      {
        "name": "offset",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "amount of elements to skip from the start",
        "default": 0
      },
      {
        "name": "limit",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "amount of elements to retrieve",
        "default": 5
      }
    ],
    "responseContentType": "application/json",
    "responseSchema": "array",
    "executionMode": "quorum",
    "indexingRequirement": "indexer"
  },
  {
    "method": "GET",
    "path": "/blockchain/box/unspent/byTemplateHash/{hash}",
    "operationId": "getBoxesByTemplateHashUnspent",
    "description": "Retrieve unspent boxes by their contract template hash",
    "pathParameters": [
      {
        "name": "hash",
        "in": "path",
        "required": true,
        "description": "blake2b256 hash of an ErgoTree template encoded in base 16"
      }
    ],
    "queryParameters": [
      {
        "name": "offset",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "amount of elements to skip from the start",
        "default": 0
      },
      {
        "name": "limit",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "amount of elements to retrieve",
        "default": 5
      },
      {
        "name": "sortDirection",
        "in": "query",
        "required": false,
        "type": "string",
        "description": "desc = new boxes first ; asc = old boxes first",
        "default": "desc"
      },
      {
        "name": "includeUnconfirmed",
        "in": "query",
        "required": false,
        "type": "boolean",
        "description": "if true include unconfirmed transactions from mempool",
        "default": false
      },
      {
        "name": "excludeMempoolSpent",
        "in": "query",
        "required": false,
        "type": "boolean",
        "description": "if true exclude spent inputs from mempool",
        "default": false
      }
    ],
    "responseContentType": "application/json",
    "responseSchema": "array",
    "executionMode": "quorum",
    "indexingRequirement": "indexer"
  },
  {
    "method": "GET",
    "path": "/blockchain/box/range",
    "operationId": "getBoxRange",
    "description": "Get a range of box ids",
    "pathParameters": [],
    "queryParameters": [
      {
        "name": "offset",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "amount of elements to skip from the start",
        "default": 0
      },
      {
        "name": "limit",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "amount of elements to retrieve",
        "default": 5
      }
    ],
    "responseContentType": "application/json",
    "responseSchema": "array",
    "executionMode": "quorum",
    "indexingRequirement": "indexer"
  },
  {
    "method": "POST",
    "path": "/blockchain/box/byErgoTree",
    "operationId": "getBoxesByErgoTree",
    "description": "Retrieve boxes by their associated ergotree",
    "pathParameters": [],
    "queryParameters": [
      {
        "name": "offset",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "amount of elements to skip from the start",
        "default": 0
      },
      {
        "name": "limit",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "amount of elements to retrieve",
        "default": 5
      }
    ],
    "requestBody": {
      "required": true,
      "contentType": "application/json",
      "schema": "string"
    },
    "responseContentType": "application/json",
    "responseSchema": "object",
    "executionMode": "quorum",
    "indexingRequirement": "indexer"
  },
  {
    "method": "POST",
    "path": "/blockchain/box/unspent/byErgoTree",
    "operationId": "getBoxesByErgoTreeUnspent",
    "description": "Retrieve unspent boxes by their associated ergotree",
    "pathParameters": [],
    "queryParameters": [
      {
        "name": "offset",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "amount of elements to skip from the start",
        "default": 0
      },
      {
        "name": "limit",
        "in": "query",
        "required": false,
        "type": "integer",
        "format": "int32",
        "description": "amount of elements to retrieve",
        "default": 5
      },
      {
        "name": "sortDirection",
        "in": "query",
        "required": false,
        "type": "string",
        "description": "desc = new boxes first ; asc = old boxes first",
        "default": "desc"
      },
      {
        "name": "includeUnconfirmed",
        "in": "query",
        "required": false,
        "type": "boolean",
        "description": "if true include unconfirmed transactions from mempool",
        "default": false
      },
      {
        "name": "excludeMempoolSpent",
        "in": "query",
        "required": false,
        "type": "boolean",
        "description": "if true exclude spent inputs from mempool",
        "default": false
      }
    ],
    "requestBody": {
      "required": true,
      "contentType": "application/json",
      "schema": "string"
    },
    "responseContentType": "application/json",
    "responseSchema": "object",
    "executionMode": "quorum",
    "indexingRequirement": "indexer"
  },
  {
    "method": "GET",
    "path": "/blockchain/token/byId/{tokenId}",
    "operationId": "getTokenById",
    "description": "Retrieve minting information about a token",
    "pathParameters": [
      {
        "name": "tokenId",
        "in": "path",
        "required": true,
        "type": "string",
        "description": "id of the wanted token"
      }
    ],
    "queryParameters": [],
    "responseContentType": "application/json",
    "responseSchema": "IndexedToken",
    "executionMode": "quorum",
    "indexingRequirement": "indexer"
  },
  {
    "method": "POST",
    "path": "/blockchain/tokens",
    "operationId": "getTokensByIds",
    "description": "Retrieve minting information about a list of tokens",
    "pathParameters": [],
    "queryParameters": [],
    "requestBody": {
      "required": true,
      "contentType": "application/json",
      "schema": "array"
    },
    "responseContentType": "application/json",
    "responseSchema": "array",
    "executionMode": "quorum",
    "indexingRequirement": "indexer"
  },
  {
    "method": "POST",
    "path": "/blockchain/balance",
    "operationId": "getAddressBalanceTotal",
    "description": "Retrieve confirmed and unconfirmed balance of an address",
    "pathParameters": [],
    "queryParameters": [],
    "requestBody": {
      "required": true,
      "contentType": "application/json",
      "schema": "string"
    },
    "responseContentType": "application/json",
    "responseSchema": "object",
    "executionMode": "quorum",
    "indexingRequirement": "indexer"
  }
]);

export function findErgoApiOperation(method: string, path: string): ErgoApiOperation | undefined {
  const normalizedMethod = method.toUpperCase();
  return ERGO_API_OPERATIONS.find((operation) => operation.method === normalizedMethod && matchErgoPath(operation.path, path));
}

export function matchErgoPath(template: string, path: string): boolean {
  const expected = template.split('/').filter(Boolean);
  const actual = path.split('/').filter(Boolean);
  return expected.length === actual.length && expected.every((segment, index) => segment.startsWith('{') && segment.endsWith('}') || segment === actual[index]);
}
