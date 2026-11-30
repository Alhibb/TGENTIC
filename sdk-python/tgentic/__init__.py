"""tgentic — Python SDK for TGENTIC agent reputation. Zero dependencies."""

from .client import ADDRESSES, CHAIN_ID, MAINNET_RPC, Client, create_client
from .flags import compute_flags
from .gate import chain_id, private_feedback_message, tally, tally_prepare, tally_private

__version__ = "0.1.0"
__all__ = ["ADDRESSES", "CHAIN_ID", "MAINNET_RPC", "Client", "create_client", "compute_flags", "chain_id", "private_feedback_message", "tally", "tally_prepare", "tally_private"]
